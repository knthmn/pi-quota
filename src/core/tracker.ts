import { builtinQuotaAdapters } from "../adapters/index.ts";
import { QuotaRateLimitError } from "./errors.ts";
import { mergeCacheEntry, mergeSnapshot } from "./merge.ts";
import type {
  QuotaAdapter,
  QuotaCache,
  QuotaCacheEntry,
  QuotaGetOptions,
  QuotaMatchInput,
  QuotaObservation,
  QuotaSnapshot,
  QuotaTarget,
  QuotaTracker,
} from "./types.ts";
import { parseCacheEntry } from "./validate.ts";

export const DEFAULT_MAX_AGE_MS = 60_000;
export const INITIAL_BACKOFF_MS = 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;

export interface QuotaTrackerOptions {
  cache: QuotaCache;
  adapters?: QuotaAdapter[];
  now?: () => number;
}

interface AccountState {
  entry: QuotaCacheEntry;
  loaded?: Promise<void>;
  writes: Promise<void>;
  pull?: SharedPull;
  match?: QuotaMatchInput;
  subscribers: Set<(s: QuotaSnapshot) => void>;
}

interface SharedPull {
  promise: Promise<QuotaSnapshot | undefined>;
  controller: AbortController;
  waiters: number;
}

function isFresh(
  snapshot: QuotaSnapshot,
  maxAgeMs: number,
  now: number,
): boolean {
  const oldest = Math.min(
    snapshot.observedAt,
    ...snapshot.windows.map((w) => w.observedAt),
  );
  return now - oldest <= maxAgeMs;
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new DOMException("Aborted", "AbortError");
}

export function createQuotaTracker(o: QuotaTrackerOptions): QuotaTracker {
  const { cache } = o;
  const now = o.now ?? Date.now;
  const adapters: QuotaAdapter[] = [
    ...(o.adapters ?? []),
    ...builtinQuotaAdapters,
  ];
  const accounts = new Map<string, AccountState>();

  function state(account: string): AccountState {
    let s = accounts.get(account);
    if (!s) {
      s = { entry: {}, writes: Promise.resolve(), subscribers: new Set() };
      accounts.set(account, s);
    }
    return s;
  }

  function notify(s: AccountState): void {
    const snapshot = s.entry.snapshot;
    if (!snapshot) return;
    for (const fn of s.subscribers) {
      try {
        fn(snapshot);
      } catch {
        continue;
      }
    }
  }

  async function readCache(
    account: string,
  ): Promise<QuotaCacheEntry | undefined> {
    try {
      return parseCacheEntry(await cache.read(account));
    } catch {
      return undefined;
    }
  }

  function persist(account: string, s: AccountState): Promise<void> {
    const entry = s.entry;
    s.writes = s.writes.then(async () => {
      try {
        await cache.write(account, entry);
      } catch {
        return;
      }
    });
    return s.writes;
  }

  function load(account: string, s: AccountState): Promise<void> {
    s.loaded ??= readCache(account).then((cached) => {
      if (!cached) return;
      const hadSnapshot = s.entry.snapshot !== undefined;
      try {
        s.entry = mergeCacheEntry(cached, s.entry);
      } catch {
        return;
      }
      if (!hadSnapshot) notify(s);
    });
    return s.loaded;
  }

  function remember(s: AccountState, t: QuotaMatchInput): void {
    const match: QuotaMatchInput = { ...s.match, provider: t.provider };
    if (t.model) match.model = t.model;
    if (t.authType) match.authType = t.authType;
    s.match = match;
  }

  function adapterFor(t: QuotaMatchInput): QuotaAdapter | undefined {
    return adapters.find((a) => {
      try {
        return a.matches(t);
      } catch {
        return false;
      }
    });
  }

  function apply(
    account: string,
    s: AccountState,
    provider: string,
    observation: QuotaObservation,
  ): void {
    const snapshot: QuotaSnapshot = { ...observation, account, provider };
    s.entry = {
      ...s.entry,
      snapshot: mergeSnapshot(s.entry.snapshot, snapshot),
    };
    notify(s);
  }

  function observe(t: QuotaTarget, observation: QuotaObservation): void {
    const s = state(t.account);
    remember(s, t);
    apply(t.account, s, t.provider, observation);
    void load(t.account, s).then(() => persist(t.account, s));
  }

  async function pull(
    target: QuotaTarget,
    s: AccountState,
    adapter: QuotaAdapter & Required<Pick<QuotaAdapter, "fetch">>,
    maxAgeMs: number,
    signal: AbortSignal,
  ): Promise<QuotaSnapshot | undefined> {
    await s.writes;
    const fresher = await readCache(target.account);
    if (fresher) s.entry = mergeCacheEntry(s.entry, fresher);
    signal.throwIfAborted();
    const start = now();
    const { snapshot, lastFetchAt, blockedUntil } = s.entry;
    if (snapshot && isFresh(snapshot, maxAgeMs, start)) return snapshot;
    if (blockedUntil !== undefined && start < blockedUntil) return snapshot;
    if (
      lastFetchAt !== undefined &&
      start - lastFetchAt < (adapter.minFetchIntervalMs ?? 0)
    ) {
      return snapshot;
    }
    s.entry = { ...s.entry, lastFetchAt: start };
    void persist(target.account, s);
    let observation: QuotaObservation | undefined;
    try {
      observation = await adapter.fetch(target, signal);
    } catch (error) {
      if (!(error instanceof QuotaRateLimitError)) throw error;
      const backoffMs =
        error.retryAfterMs ??
        Math.min(
          s.entry.backoffMs === undefined
            ? INITIAL_BACKOFF_MS
            : s.entry.backoffMs * 2,
          MAX_BACKOFF_MS,
        );
      s.entry = { ...s.entry, blockedUntil: now() + backoffMs, backoffMs };
      void persist(target.account, s);
      return s.entry.snapshot;
    }
    const { blockedUntil: _blocked, backoffMs: _backoff, ...rest } = s.entry;
    s.entry = rest;
    if (observation) apply(target.account, s, target.provider, observation);
    void persist(target.account, s);
    return s.entry.snapshot;
  }

  async function get(
    t: QuotaTarget,
    options?: QuotaGetOptions,
  ): Promise<QuotaSnapshot | undefined> {
    const maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const signal = options?.signal;
    signal?.throwIfAborted();
    const s = state(t.account);
    remember(s, t);
    await load(t.account, s);
    signal?.throwIfAborted();
    const snapshot = s.entry.snapshot;
    if (snapshot && isFresh(snapshot, maxAgeMs, now())) return snapshot;
    const target: QuotaTarget = { ...t };
    const model = t.model ?? s.match?.model;
    if (model) target.model = model;
    const authType = t.authType ?? s.match?.authType;
    if (authType) target.authType = authType;
    const adapter = adapterFor(target);
    if (!adapter?.fetch) return snapshot;
    const fetcher = adapter as QuotaAdapter &
      Required<Pick<QuotaAdapter, "fetch">>;
    if (!s.pull || s.pull.controller.signal.aborted) {
      const controller = new AbortController();
      const shared: SharedPull = {
        controller,
        waiters: 0,
        promise: pull(target, s, fetcher, maxAgeMs, controller.signal).finally(
          () => {
            if (s.pull === shared) delete s.pull;
          },
        ),
      };
      s.pull = shared;
    }
    return wait(s.pull, signal);
  }

  function wait(
    shared: SharedPull,
    signal: AbortSignal | undefined,
  ): Promise<QuotaSnapshot | undefined> {
    shared.waiters += 1;
    if (!signal) return shared.promise;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        shared.waiters -= 1;
        if (shared.waiters === 0) shared.controller.abort(signal.reason);
        reject(abortReason(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      shared.promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  return {
    get,
    peek(account) {
      const s = state(account);
      void load(account, s);
      return s.entry.snapshot;
    },
    observe,
    subscribe(account, fn) {
      const s = state(account);
      s.subscribers.add(fn);
      void load(account, s);
      return () => {
        s.subscribers.delete(fn);
      };
    },
    register(adapter) {
      adapters.unshift(adapter);
    },
    adapterFor,
  };
}
