import { describe, expect, test, vi } from "vite-plus/test";

import { memoryQuotaCache } from "./cache.ts";
import { QuotaRateLimitError } from "./errors.ts";
import { mergeCacheEntry } from "./merge.ts";
import { fakeModel, observation, window } from "./testing.ts";
import {
  createQuotaTracker,
  DEFAULT_MAX_AGE_MS,
  INITIAL_BACKOFF_MS,
} from "./tracker.ts";
import type {
  QuotaAdapter,
  QuotaCache,
  QuotaCacheEntry,
  QuotaObservation,
  QuotaSnapshot,
  QuotaTarget,
} from "./types.ts";

const model = fakeModel({ api: "test-api", provider: "acme" });
const target: QuotaTarget = { account: "acme", provider: "acme", model };

function clock(start = 1_000_000) {
  let time = start;
  return {
    now: () => time,
    advance(ms: number) {
      time += ms;
    },
  };
}

type Fetch = NonNullable<QuotaAdapter["fetch"]>;

function pullAdapter(fetch: Fetch, minFetchIntervalMs = 0): QuotaAdapter {
  return {
    id: "test",
    minFetchIntervalMs,
    matches: (t) => t.model?.api === "test-api",
    fetch,
  };
}

function setup(
  fetch: Fetch,
  options: { minFetchIntervalMs?: number; cache?: QuotaCache } = {},
) {
  const time = clock();
  const cache = options.cache ?? memoryQuotaCache();
  const tracker = createQuotaTracker({
    cache,
    adapters: [pullAdapter(fetch, options.minFetchIntervalMs)],
    now: time.now,
  });
  return { time, cache, tracker };
}

function pulled(time: { now: () => number }, used = 0.3): QuotaObservation {
  return observation(time.now(), [window("5h", time.now(), { used })]);
}

describe("get", () => {
  test("pulls when there is no snapshot and caches the result", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker, cache } = setup(fetch);
    fetch.mockImplementation(() => Promise.resolve(pulled(time)));

    const snap = await tracker.get(target);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(snap?.windows[0]?.used).toBe(0.3);
    expect(snap?.account).toBe("acme");
    expect(tracker.peek("acme")).toEqual(snap);
    await vi.waitFor(async () => {
      expect((await cache.read("acme"))?.snapshot).toEqual(snap);
    });
  });

  test("serves a fresh snapshot without pulling", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker } = setup(fetch);
    fetch.mockImplementation(() => Promise.resolve(pulled(time)));
    await tracker.get(target);
    time.advance(DEFAULT_MAX_AGE_MS - 1);

    await tracker.get(target);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("pulls again once a window is older than maxAgeMs", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker } = setup(fetch);
    fetch.mockImplementation(() => Promise.resolve(pulled(time)));
    await tracker.get(target);
    time.advance(5000);

    await tracker.get(target, { maxAgeMs: 1000 });

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("treats the snapshot as stale when one window is old", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker } = setup(fetch);
    fetch.mockImplementation(() => Promise.resolve(pulled(time)));
    tracker.observe(
      target,
      observation(time.now(), [window("7d", time.now(), { used: 0.1 })]),
    );
    time.advance(10_000);
    tracker.observe(
      target,
      observation(time.now(), [window("5h", time.now(), { used: 0.2 })]),
    );

    await tracker.get(target, { maxAgeMs: 5000 });

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("does not pull within minFetchIntervalMs whatever maxAgeMs asks", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker } = setup(fetch, { minFetchIntervalMs: 30_000 });
    fetch.mockImplementation(() => Promise.resolve(pulled(time)));
    const first = await tracker.get(target);
    time.advance(29_000);

    const second = await tracker.get(target, { maxAgeMs: 0 });
    time.advance(1000);
    await tracker.get(target, { maxAgeMs: 0 });

    expect(second).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("blocks pulls until retry-after after a 429", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker, cache } = setup(fetch);
    fetch.mockImplementationOnce(() => Promise.resolve(pulled(time, 0.1)));
    await tracker.get(target);
    time.advance(1000);
    fetch.mockRejectedValueOnce(new QuotaRateLimitError(120_000));

    const blocked = await tracker.get(target, { maxAgeMs: 0 });
    time.advance(119_000);
    await tracker.get(target, { maxAgeMs: 0 });

    expect(blocked?.windows[0]?.used).toBe(0.1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.waitFor(async () => {
      expect((await cache.read("acme"))?.blockedUntil).toBe(
        time.now() - 119_000 + 120_000,
      );
    });

    time.advance(1000);
    fetch.mockImplementationOnce(() => Promise.resolve(pulled(time, 0.5)));
    const after = await tracker.get(target, { maxAgeMs: 0 });

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(after?.windows[0]?.used).toBe(0.5);
    await vi.waitFor(async () => {
      const entry = await cache.read("acme");
      expect(entry?.blockedUntil).toBeUndefined();
      expect(entry?.backoffMs).toBeUndefined();
    });
  });

  test("doubles the backoff on repeated 429 without retry-after", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker } = setup(fetch);
    fetch.mockRejectedValue(new QuotaRateLimitError());

    await tracker.get(target);
    time.advance(INITIAL_BACKOFF_MS - 1);
    await tracker.get(target);
    expect(fetch).toHaveBeenCalledTimes(1);

    time.advance(1);
    await tracker.get(target);
    expect(fetch).toHaveBeenCalledTimes(2);

    time.advance(2 * INITIAL_BACKOFF_MS - 1);
    await tracker.get(target);
    expect(fetch).toHaveBeenCalledTimes(2);

    time.advance(1);
    await tracker.get(target);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test("shares one pull between concurrent calls", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker } = setup(fetch);
    let resolve: (o: QuotaObservation) => void = () => undefined;
    fetch.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );

    const calls = [tracker.get(target), tracker.get(target)];
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    resolve(pulled(time));
    const [a, b] = await Promise.all(calls);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
  });

  test("rejects on a failed pull and keeps the cached snapshot", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker } = setup(fetch);
    fetch.mockImplementationOnce(() => Promise.resolve(pulled(time)));
    const first = await tracker.get(target);
    time.advance(DEFAULT_MAX_AGE_MS + 1);
    fetch.mockRejectedValueOnce(new Error("boom"));

    await expect(tracker.get(target)).rejects.toThrow("boom");

    expect(tracker.peek("acme")).toEqual(first);
  });

  test("returns the cached snapshot when the adapter cannot pull", async () => {
    const time = clock();
    const tracker = createQuotaTracker({
      cache: memoryQuotaCache(),
      adapters: [{ id: "headers-only", matches: () => true }],
      now: time.now,
    });

    expect(await tracker.get(target)).toBeUndefined();
    tracker.observe(target, pulled(time));
    time.advance(DEFAULT_MAX_AGE_MS * 2);

    expect((await tracker.get(target))?.windows).toHaveLength(1);
  });

  test("uses the model and auth type remembered from earlier calls", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { time, tracker } = setup(fetch);
    fetch.mockImplementation(() => Promise.resolve(pulled(time)));
    tracker.observe(
      { ...target, authType: "oauth" },
      observation(time.now() - DEFAULT_MAX_AGE_MS * 2, []),
    );
    const auth = () => Promise.resolve(undefined);

    await tracker.get({ account: "acme", provider: "acme", auth });

    expect(fetch).toHaveBeenCalledWith(
      { account: "acme", provider: "acme", auth, model, authType: "oauth" },
      expect.any(AbortSignal),
    );
  });

  test("rereads the cache before pulling so other processes' pulls count", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const shared = memoryQuotaCache();
    const { time, tracker } = setup(fetch, {
      cache: shared,
      minFetchIntervalMs: 30_000,
    });
    fetch.mockImplementation(() => Promise.resolve(pulled(time, 0.1)));
    await tracker.get(target);
    time.advance(DEFAULT_MAX_AGE_MS + 1);
    const other: QuotaCacheEntry = {
      lastFetchAt: time.now(),
      snapshot: {
        account: "acme",
        provider: "acme",
        ...pulled(time, 0.9),
      },
    };
    await vi.waitFor(async () => {
      expect((await shared.read("acme"))?.snapshot).toBeDefined();
    });
    await shared.write("acme", other);

    const snap = await tracker.get(target);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(snap?.windows[0]?.used).toBe(0.9);
  });

  test("rejects with the caller's abort reason and aborts the pull", async () => {
    const fetch = vi.fn<NonNullable<QuotaAdapter["fetch"]>>();
    const { tracker } = setup(fetch);
    let pullSignal: AbortSignal | undefined;
    fetch.mockImplementation((_t, signal) => {
      pullSignal = signal;
      return new Promise(() => undefined);
    });
    const controller = new AbortController();

    const call = tracker.get(target, { signal: controller.signal });
    await vi.waitFor(() => {
      expect(pullSignal).toBeDefined();
    });
    controller.abort(new Error("stop"));

    await expect(call).rejects.toThrow("stop");
    expect(pullSignal?.aborted).toBe(true);
  });
});

describe("adapters", () => {
  test("puts application adapters before built-in ones and registered ones first", () => {
    const tracker = createQuotaTracker({
      cache: memoryQuotaCache(),
      adapters: [{ id: "app", matches: () => true }],
    });
    expect(tracker.adapterFor({ provider: "x" })?.id).toBe("app");

    tracker.register({ id: "late", matches: () => true });

    expect(tracker.adapterFor({ provider: "x" })?.id).toBe("late");
  });

  test("skips an adapter whose matches throws", () => {
    const tracker = createQuotaTracker({
      cache: memoryQuotaCache(),
      adapters: [
        {
          id: "broken",
          matches: () => {
            throw new Error("nope");
          },
        },
        { id: "ok", matches: () => true },
      ],
    });

    expect(tracker.adapterFor({ provider: "x" })?.id).toBe("ok");
  });
});

describe("observe and cache", () => {
  test("reads an account from the cache on first use", async () => {
    const cache = memoryQuotaCache();
    const stored: QuotaSnapshot = {
      account: "acme",
      provider: "acme",
      observedAt: 1,
      source: "endpoint",
      windows: [window("7d", 1, { used: 0.7 })],
    };
    await cache.write("acme", { snapshot: stored });
    const tracker = createQuotaTracker({ cache });
    const seen: QuotaSnapshot[] = [];
    tracker.subscribe("acme", (s) => seen.push(s));

    await vi.waitFor(() => {
      expect(tracker.peek("acme")).toEqual(stored);
    });
    expect(seen).toEqual([stored]);
  });

  test("merges observations into the cached state", async () => {
    const cache = memoryQuotaCache();
    await cache.write("acme", {
      lastFetchAt: 5,
      snapshot: {
        account: "acme",
        provider: "acme",
        observedAt: 1,
        source: "endpoint",
        windows: [window("7d", 1, { used: 0.7 })],
      },
    });
    const tracker = createQuotaTracker({ cache });

    tracker.observe(target, observation(2, [window("5h", 2, { used: 0.1 })]));

    await vi.waitFor(async () => {
      const entry = await cache.read("acme");
      expect(entry?.lastFetchAt).toBe(5);
      expect(entry?.snapshot?.windows.map((w) => w.id)).toEqual(["7d", "5h"]);
    });
  });

  test("notifies every subscriber even when one throws or the cache write fails", async () => {
    const write = vi.fn(() => Promise.reject(new Error("disk full")));
    const tracker = createQuotaTracker({
      cache: { read: () => Promise.resolve(undefined), write },
    });
    const good = vi.fn();
    tracker.subscribe("acme", () => {
      throw new Error("bad subscriber");
    });
    tracker.subscribe("acme", good);

    tracker.observe(target, observation(1, [window("5h", 1, { used: 0.2 })]));
    tracker.observe(target, observation(2, [window("5h", 2, { used: 0.3 })]));

    expect(good).toHaveBeenCalledTimes(2);
    expect(tracker.peek("acme")?.windows[0]?.used).toBe(0.3);
    await vi.waitFor(() => {
      expect(write).toHaveBeenCalled();
    });
  });

  test("keeps working when the cache read fails", async () => {
    const tracker = createQuotaTracker({
      cache: {
        read: () => Promise.reject(new Error("offline")),
        write: () => Promise.resolve(),
      },
      adapters: [
        pullAdapter(() =>
          Promise.resolve(observation(1, [window("5h", 1, { used: 0.4 })])),
        ),
      ],
      now: () => 1,
    });

    expect((await tracker.get(target))?.windows[0]?.used).toBe(0.4);
  });

  test("stops notifying after unsubscribe", () => {
    const tracker = createQuotaTracker({ cache: memoryQuotaCache() });
    const fn = vi.fn();
    const unsubscribe = tracker.subscribe("acme", fn);
    unsubscribe();

    tracker.observe(target, observation(1, []));

    expect(fn).not.toHaveBeenCalled();
  });

  test("ignores a malformed cache entry and keeps working", async () => {
    const tracker = createQuotaTracker({
      cache: {
        read: () =>
          Promise.resolve({
            snapshot: { account: "acme", provider: "acme", observedAt: 1 },
            lastFetchAt: "yesterday",
          } as unknown as QuotaCacheEntry),
        write: () => Promise.resolve(),
      },
      adapters: [
        pullAdapter(() =>
          Promise.resolve(observation(1, [window("5h", 1, { used: 0.4 })])),
        ),
      ],
      now: () => 1,
    });

    const snap = await tracker.get(target);
    tracker.observe(target, observation(2, [window("7d", 2, { used: 0.1 })]));

    expect(snap?.windows.map((w) => w.id)).toEqual(["5h"]);
    expect(tracker.peek("acme")?.windows.map((w) => w.id)).toEqual([
      "5h",
      "7d",
    ]);
  });
});

describe("abort and shared caches", () => {
  test("rejects when the caller aborts while the cache read is pending", async () => {
    let finishRead: () => void = () => undefined;
    const fetch = vi.fn<Fetch>(() => new Promise(() => undefined));
    const tracker = createQuotaTracker({
      cache: {
        read: () =>
          new Promise((r) => {
            finishRead = () => {
              r(undefined);
            };
          }),
        write: () => Promise.resolve(),
      },
      adapters: [pullAdapter(fetch)],
    });
    const controller = new AbortController();

    const call = tracker.get(target, { signal: controller.signal });
    controller.abort(new Error("stop"));
    finishRead();

    await expect(call).rejects.toThrow("stop");
    expect(fetch).not.toHaveBeenCalled();
  });

  test("does not use the fetch slot when the caller aborts before the pull starts", async () => {
    let slowRead: (() => void) | undefined;
    let reads = 0;
    const inner = memoryQuotaCache();
    const cache: QuotaCache = {
      read: async (account) => {
        reads += 1;
        if (reads === 2) {
          await new Promise<void>((r) => {
            slowRead = r;
          });
        }
        return inner.read(account);
      },
      write: (account, entry) => inner.write(account, entry),
    };
    const fetch = vi.fn<Fetch>();
    const { time, tracker } = setup(fetch, {
      cache,
      minFetchIntervalMs: 60_000,
    });
    fetch.mockImplementation((_t, signal) =>
      signal.aborted
        ? Promise.reject(new Error("aborted"))
        : Promise.resolve(pulled(time)),
    );
    const controller = new AbortController();

    const call = tracker.get(target, { signal: controller.signal });
    await vi.waitFor(() => {
      expect(slowRead).toBeDefined();
    });
    controller.abort(new Error("stop"));
    slowRead?.();
    await expect(call).rejects.toThrow("stop");
    time.advance(1000);
    const later = await tracker.get(target);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(later?.windows).toHaveLength(1);
  });

  test("resets the backoff after a successful pull with a merging cache", async () => {
    const inner = memoryQuotaCache();
    const merging: QuotaCache = {
      read: (account) => inner.read(account),
      write: async (account, entry) => {
        await inner.write(
          account,
          mergeCacheEntry(await inner.read(account), entry),
        );
      },
    };
    const fetch = vi.fn<Fetch>();
    const { time, tracker } = setup(fetch, { cache: merging });
    fetch.mockRejectedValueOnce(new QuotaRateLimitError());
    await tracker.get(target);
    time.advance(INITIAL_BACKOFF_MS);
    fetch.mockImplementationOnce(() => Promise.resolve(pulled(time)));
    await tracker.get(target);
    time.advance(DEFAULT_MAX_AGE_MS + 1);
    fetch.mockRejectedValueOnce(new QuotaRateLimitError());

    await tracker.get(target);

    await vi.waitFor(async () => {
      const entry = await merging.read("acme");
      expect(entry?.backoffMs).toBe(INITIAL_BACKOFF_MS);
      expect(entry?.blockedUntil).toBe(time.now() + INITIAL_BACKOFF_MS);
    });
  });
});
