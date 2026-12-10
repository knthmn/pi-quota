import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  withClientIdentity,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AuthCheck,
  type Model,
  type Models,
  type MutableModels,
  type ProviderResponse,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vite-plus/test";

import { memoryQuotaCache } from "../../core/cache.ts";
import { fakeModel, observation, window } from "../../core/testing.ts";
import { createQuotaTracker } from "../../core/tracker.ts";
import type { QuotaAdapter, QuotaTracker } from "../../core/types.ts";
import { withQuota } from "./index.ts";

const model = fakeModel({ api: "test-api", provider: "conn-1" });
const nativeModel = fakeModel({ api: "test-api", provider: "native" });
const response: ProviderResponse = {
  status: 200,
  headers: { "x-used": "0.25" },
};
const streamEvent = { type: "rate_limits", used: 0.5 };

function finalMessage(): AssistantMessage {
  return {
    ...fauxAssistantMessage("done"),
    api: model.api,
    provider: model.provider,
    model: model.id,
  };
}

function events(message: AssistantMessage): AssistantMessageEvent[] {
  return [
    { type: "start", partial: message },
    { type: "done", reason: "stop", message },
  ];
}

interface FakeOptions {
  authType?: AuthCheck["type"];
}

function fakeModels(o: FakeOptions = {}) {
  const base = withClientIdentity(createModels(), {});
  const checkAuth = vi.fn(() =>
    Promise.resolve<AuthCheck | undefined>({ type: o.authType ?? "oauth" }),
  );
  const seenOptions: (StreamOptions | undefined)[] = [];
  async function respond(options: StreamOptions | undefined) {
    seenOptions.push(options);
    await options?.onResponse?.(response, nativeModel);
    await options?.onProviderStreamEvent?.(streamEvent, nativeModel);
  }
  function stream(_model: Model<Api>, _c: unknown, options?: StreamOptions) {
    const s = createAssistantMessageEventStream();
    const message = finalMessage();
    void respond(options).then(() => {
      for (const event of events(message)) s.push(event);
      s.end();
    });
    return s;
  }
  async function complete(
    _model: Model<Api>,
    _c: unknown,
    options?: StreamOptions,
  ) {
    await respond(options);
    return finalMessage();
  }
  const models: MutableModels = {
    ...base,
    checkAuth,
    login: vi.fn(() => Promise.resolve({ type: "api_key", key: "k" } as never)),
    logout: vi.fn(() => Promise.resolve()),
    stream,
    streamSimple: stream,
    streamDeferred: stream,
    complete,
    completeSimple: complete,
    fetchDeferred: complete,
  };
  return { models, checkAuth, seenOptions };
}

function recordingAdapter(
  overrides: Partial<QuotaAdapter> = {},
): QuotaAdapter & { calls: string[] } {
  const calls: string[] = [];
  return {
    id: "recording",
    calls,
    matches: (t) => t.model?.api === "test-api" && t.authType === "oauth",
    fromHeaders: (res, m) => {
      calls.push(`headers:${m.provider}`);
      return observation(1, [
        window("5h", 1, {
          source: "headers",
          used: Number(res.headers["x-used"]),
        }),
      ]);
    },
    fromStreamEvent: (_data, m) => {
      calls.push(`stream:${m.provider}`);
      return observation(2, [window("7d", 2, { source: "stream", used: 0.5 })]);
    },
    fromMessage: (msg) => {
      calls.push(`message:${msg.provider}`);
      return observation(3, [window("1d", 3, { source: "message" })]);
    },
    ...overrides,
  };
}

function setup(adapter: QuotaAdapter, o: FakeOptions = {}) {
  const fake = fakeModels(o);
  const tracker: QuotaTracker = createQuotaTracker({
    cache: memoryQuotaCache(),
    adapters: [adapter],
  });
  return { ...fake, tracker };
}

async function drain(stream: AsyncIterable<AssistantMessageEvent>) {
  const seen: string[] = [];
  for await (const event of stream) seen.push(event.type);
  return seen;
}

describe("withQuota", () => {
  test("records headers, stream events and the final message under the call's model", async () => {
    const adapter = recordingAdapter();
    const { models, tracker } = setup(adapter);
    const quota = withQuota(models, tracker);

    const seen = await drain(quota.streamSimple(model, { messages: [] }));

    expect(seen).toEqual(["start", "done"]);
    await vi.waitFor(() => {
      expect(
        tracker
          .peek("conn-1")
          ?.windows.map((w) => w.id)
          .sort(),
      ).toEqual(["1d", "5h", "7d"]);
    });
    expect(adapter.calls.sort()).toEqual([
      "headers:conn-1",
      "message:conn-1",
      "stream:conn-1",
    ]);
    expect(tracker.peek("conn-1")?.provider).toBe("conn-1");
  });

  const handle = { id: "deferred" } as never;
  const chatCalls: [string, (q: Models) => Promise<unknown>][] = [
    ["stream", (q) => drain(q.stream(model, { messages: [] }))],
    ["streamSimple", (q) => drain(q.streamSimple(model, { messages: [] }))],
    ["streamDeferred", (q) => drain(q.streamDeferred(model, handle))],
    ["complete", (q) => q.complete(model, { messages: [] })],
    ["completeSimple", (q) => q.completeSimple(model, { messages: [] })],
    ["fetchDeferred", (q) => q.fetchDeferred(model, handle)],
  ];

  test.each(chatCalls)(
    "records headers, stream events and the message through %s",
    async (_name, call) => {
      const adapter = recordingAdapter();
      const { models, tracker } = setup(adapter);
      const quota = withQuota(models, tracker);

      await call(quota);

      await vi.waitFor(() => {
        expect([...adapter.calls].sort()).toEqual([
          "headers:conn-1",
          "message:conn-1",
          "stream:conn-1",
        ]);
      });
    },
  );

  test("runs the caller's hooks first with the model pi-ai passes", async () => {
    const adapter = recordingAdapter();
    const { models, tracker } = setup(adapter);
    const quota = withQuota(models, tracker);
    const order: string[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const onResponse = vi.fn(async (_r: ProviderResponse, m: Model<Api>) => {
      await tick();
      order.push(`caller-response:${m.provider}`);
    });
    const onProviderStreamEvent = vi.fn(async (_d: unknown, m: Model<Api>) => {
      await tick();
      order.push(`caller-stream:${m.provider}`);
    });
    const recorded = adapter.calls;
    const push = recorded.push.bind(recorded);
    recorded.push = (...items: string[]) => {
      order.push(...items);
      return push(...items);
    };

    await quota.complete(
      model,
      { messages: [] },
      {
        onResponse,
        onProviderStreamEvent,
      },
    );

    expect(onResponse).toHaveBeenCalledWith(response, nativeModel);
    expect(onProviderStreamEvent).toHaveBeenCalledWith(
      streamEvent,
      nativeModel,
    );
    await vi.waitFor(() => {
      expect(order.slice(0, 4)).toEqual([
        "caller-response:native",
        "headers:conn-1",
        "caller-stream:native",
        "stream:conn-1",
      ]);
    });
  });

  test("keeps the caller's other options", async () => {
    const { models, tracker, seenOptions } = setup(recordingAdapter());
    const quota = withQuota(models, tracker);

    await quota.complete(model, { messages: [] }, { maxTokens: 12 });

    expect(seenOptions[0]?.maxTokens).toBe(12);
  });

  test("passes a request with no account through unchanged", async () => {
    const adapter = recordingAdapter();
    const { models, tracker, seenOptions } = setup(adapter);
    const quota = withQuota(models, tracker, { account: () => undefined });
    const options = { maxTokens: 5 };

    await quota.complete(model, { messages: [] }, options);

    expect(seenOptions[0]).toBe(options);
    expect(tracker.peek("conn-1")).toBeUndefined();
  });

  test("uses the account the application maps the model to", async () => {
    const { models, tracker } = setup(recordingAdapter());
    const quota = withQuota(models, tracker, {
      account: (m) => `team:${m.provider}`,
    });

    await quota.complete(model, { messages: [] });

    await vi.waitFor(() => {
      expect(tracker.peek("team:conn-1")).toBeDefined();
    });
  });

  test("picks the adapter by auth type, checked once per provider", async () => {
    const adapter = recordingAdapter();
    const { models, tracker, checkAuth } = setup(adapter, {
      authType: "api_key",
    });
    const quota = withQuota(models, tracker);

    await quota.complete(model, { messages: [] });
    await quota.complete(model, { messages: [] });
    await new Promise((r) => setTimeout(r, 10));

    expect(adapter.calls).toEqual([]);
    expect(checkAuth).toHaveBeenCalledTimes(1);
    expect(checkAuth).toHaveBeenCalledWith("conn-1");
  });

  test("checks auth again after login or logout through the wrapper", async () => {
    const { models, tracker, checkAuth } = setup(recordingAdapter());
    const quota = withQuota(models, tracker);

    await quota.complete(model, { messages: [] });
    await quota.login("conn-1", "oauth", {} as never);
    await quota.complete(model, { messages: [] });
    await quota.logout("conn-1");
    await quota.complete(model, { messages: [] });

    expect(checkAuth).toHaveBeenCalledTimes(3);
  });

  test("never fails the request when the adapter throws", async () => {
    const boom = () => {
      throw new Error("parse failure");
    };
    const { models, tracker } = setup(
      recordingAdapter({
        fromHeaders: boom,
        fromStreamEvent: boom,
        fromMessage: boom,
      }),
    );
    const quota = withQuota(models, tracker);

    const seen = await drain(quota.stream(model, { messages: [] }));
    const message = await quota.complete(model, { messages: [] });

    expect(seen).toEqual(["start", "done"]);
    expect(message.stopReason).toBe("stop");
  });

  test("never fails the request when the account mapping or checkAuth throws", async () => {
    const { models, tracker } = setup(recordingAdapter());
    models.checkAuth = () => Promise.reject(new Error("store down"));
    const quota = withQuota(models, tracker, {
      account: (m) => {
        if (m.id === "explode") throw new Error("mapping");
        return m.provider;
      },
    });

    await quota.complete(fakeModel({ id: "explode" }), { messages: [] });
    await quota.complete(model, { messages: [] });
  });

  test.each([
    ["onResponse", "headers:conn-1"],
    ["onProviderStreamEvent", "stream:conn-1"],
  ])("still records when the caller's %s throws", async (hook, expected) => {
    const adapter = recordingAdapter();
    const { models, tracker } = setup(adapter);
    const quota = withQuota(models, tracker);
    const options = {
      [hook]: () => {
        throw new Error("caller");
      },
    };

    await expect(
      quota.complete(model, { messages: [] }, options),
    ).rejects.toThrow("caller");

    await vi.waitFor(() => {
      expect(adapter.calls).toContain(expected);
    });
  });

  test("checks auth again after a failed check, sync or async", async () => {
    const adapter = recordingAdapter();
    const { models, tracker, checkAuth } = setup(adapter);
    checkAuth
      .mockImplementationOnce(() => Promise.reject(new Error("store down")))
      .mockImplementationOnce(() => {
        throw new Error("sync");
      });
    const quota = withQuota(models, tracker);

    await quota.complete(model, { messages: [] });
    await vi.waitFor(() => {
      expect(checkAuth).toHaveBeenCalledTimes(1);
    });
    await new Promise((r) => setTimeout(r, 0));
    await quota.complete(model, { messages: [] });
    await new Promise((r) => setTimeout(r, 0));
    await quota.complete(model, { messages: [] });

    expect(checkAuth).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => {
      expect(adapter.calls).toContain("headers:conn-1");
    });
  });

  test("keeps an empty auth check until the provider changes", async () => {
    const { models, tracker, checkAuth } = setup(recordingAdapter());
    checkAuth.mockImplementation(() => Promise.resolve(undefined));
    const quota = withQuota(models, tracker);

    await quota.complete(model, { messages: [] });
    await new Promise((r) => setTimeout(r, 0));
    await quota.complete(model, { messages: [] });

    expect(checkAuth).toHaveBeenCalledTimes(1);
  });

  test("checks auth again after the provider changes through the wrapper", async () => {
    const { models, tracker, checkAuth } = setup(recordingAdapter());
    vi.spyOn(models, "setProvider").mockImplementation(() => undefined);
    vi.spyOn(models, "deleteProvider").mockImplementation(() => undefined);
    vi.spyOn(models, "clearProviders").mockImplementation(() => undefined);
    const quota = withQuota(models, tracker);

    await quota.complete(model, { messages: [] });
    quota.setProvider({ id: "conn-1" } as never);
    await quota.complete(model, { messages: [] });
    quota.deleteProvider("conn-1");
    await quota.complete(model, { messages: [] });
    quota.clearProviders();
    await quota.complete(model, { messages: [] });

    expect(checkAuth).toHaveBeenCalledTimes(4);
  });

  test("returns a MutableModels for a MutableModels input", () => {
    const { models, tracker } = setup(recordingAdapter());
    const deleteProvider = vi.spyOn(models, "deleteProvider");

    const quota: MutableModels = withQuota(models, tracker);
    quota.deleteProvider("x");

    expect("setProvider" in quota).toBe(true);
    expect(deleteProvider).toHaveBeenCalledWith("x");
  });

  test("returns a plain Models for a Models input", () => {
    const { models, tracker } = setup(recordingAdapter());
    const plain: Models = Object.fromEntries(
      Object.entries(models).filter(
        ([key]) =>
          !["setProvider", "deleteProvider", "clearProviders"].includes(key),
      ),
    ) as unknown as Models;

    const quota = withQuota(plain, tracker);

    expect("setProvider" in quota).toBe(false);
  });
});
