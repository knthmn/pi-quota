import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vite-plus/test";

import { fixture, headerFixture } from "../../adapters/parsers/fixture.ts";
import { memoryQuotaCache } from "../../core/cache.ts";
import { QuotaRateLimitError } from "../../core/errors.ts";
import { fakeModel, observation, window } from "../../core/testing.ts";
import type { QuotaAdapter, QuotaCache } from "../../core/types.ts";
import {
  CACHE_FILE_NAME,
  createQuotaExtension,
  STATUS_KEY,
} from "./extension.ts";

const agentDir = vi.hoisted(() => vi.fn(() => "/nonexistent"));

vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: agentDir }));

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

interface Command {
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

const NOW = new Date(2026, 11, 10, 12, 0).getTime();
const RESET = new Date(2026, 11, 10, 14, 0).getTime();

const anthropic = fakeModel();
const claudeCode = fakeModel({
  provider: "claude-code",
  api: "claude-code-stream-json" as Api,
  baseUrl: "",
});
const codex = fakeModel({
  provider: "openai-codex",
  id: "gpt-5",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api",
});

function fakeAdapter(fetch = vi.fn()): QuotaAdapter {
  return {
    id: "fake",
    minFetchIntervalMs: 60_000,
    matches: (t) =>
      t.model?.api === "anthropic-messages" ||
      t.model?.api === "openai-codex-responses",
    fromHeaders: (res) => {
      const used = res.headers["x-used"];
      if (used === undefined) return undefined;
      return observation(
        NOW,
        [
          window("5h", NOW, {
            source: "headers",
            used: Number(used),
            resetsAt: RESET,
          }),
        ],
        { source: "headers" },
      );
    },
    fromStreamEvent: (data) =>
      typeof data === "object" && data !== null && "used" in data
        ? observation(
            NOW,
            [
              window("7d", NOW, {
                source: "stream",
                used: Number(data.used),
                status: "warning",
              }),
            ],
            { source: "stream" },
          )
        : undefined,
    fromMessage: (msg) =>
      msg.stopReason === "error"
        ? observation(
            NOW,
            [window("5h", NOW, { source: "message", status: "exhausted" })],
            { source: "message" },
          )
        : undefined,
    fetch,
  };
}

function message(model: Model<Api>, fields: Partial<AssistantMessage> = {}) {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {},
    stopReason: "stop",
    timestamp: NOW,
    ...fields,
  } as unknown as AssistantMessage;
}

async function setup(
  options: {
    adapter?: QuotaAdapter;
    cache?: QuotaCache;
    model?: Model<Api>;
    available?: Model<Api>[];
    oauth?: boolean;
    defaultPath?: boolean;
    builtin?: boolean;
  } = {},
) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();
  const pi = {
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => undefined;
    },
    registerCommand(name: string, command: Command) {
      commands.set(name, command);
    },
  } as unknown as ExtensionAPI;
  const statuses: (string | undefined)[] = [];
  const notes: string[] = [];
  const getProviderAuth = vi.fn(() =>
    Promise.resolve({ auth: { apiKey: "sk-test" } }),
  );
  const available = options.available ?? [anthropic];
  const ctx = {
    hasUI: true,
    model: options.model ?? anthropic,
    ui: {
      setStatus: (key: string, text: string | undefined) => {
        expect(key).toBe(STATUS_KEY);
        statuses.push(text);
      },
      notify: (text: string) => notes.push(text),
    },
    modelRegistry: {
      getProviderAuth,
      isUsingOAuth: () => options.oauth ?? true,
      getAvailable: () => available,
      find: (provider: string, id: string) =>
        available.find((m) => m.provider === provider && m.id === id),
    },
  };
  await createQuotaExtension({
    ...(options.defaultPath
      ? {}
      : { cache: options.cache ?? memoryQuotaCache() }),
    ...(options.builtin
      ? {}
      : { adapters: [options.adapter ?? fakeAdapter()] }),
    now: () => NOW,
  })(pi);
  const emit = async (event: string, payload: object) => {
    for (const handler of handlers.get(event) ?? []) {
      await handler({ type: event, ...payload }, ctx);
    }
  };
  const command = async (args: string) => {
    const quota = commands.get("quota");
    if (!quota) throw new Error("no /quota command");
    await quota.handler(args, ctx as unknown as ExtensionCommandContext);
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { ctx, emit, command, statuses, notes, getProviderAuth, settle };
}

describe("coding agent extension", () => {
  it("shows the footer status from response headers", async () => {
    const t = await setup();
    await t.emit("after_provider_response", {
      status: 200,
      headers: { "x-used": "0.23" },
    });
    expect(t.statuses.at(-1)).toBe("5h 23% (resets 14:00)");
  });

  it("adds stream events and warning words to the status", async () => {
    const t = await setup({ model: codex, available: [codex] });
    await t.emit("after_provider_response", {
      status: 200,
      headers: { "x-used": "0.23" },
    });
    await t.emit("provider_stream_event", {
      provider: codex.provider,
      api: codex.api,
      model: codex.id,
      data: { used: 0.39 },
    });
    expect(t.statuses.at(-1)).toBe("5h 23% · 7d 39% warning (resets 14:00)");
  });

  it("reads assistant messages and ignores other roles", async () => {
    const t = await setup();
    await t.emit("message_end", {
      message: { role: "user", content: "hi", timestamp: NOW },
    });
    expect(t.statuses.filter(Boolean)).toEqual([]);
    await t.emit("message_end", {
      message: message(anthropic, { stopReason: "error" }),
    });
    expect(t.statuses.at(-1)).toBe("5h exhausted");
  });

  it("shows nothing and pulls nothing for a provider without an adapter", async () => {
    const fetch = vi.fn();
    const t = await setup({
      adapter: fakeAdapter(fetch),
      model: claudeCode,
      available: [claudeCode],
    });
    await t.emit("session_start", { reason: "startup" });
    await t.emit("message_end", { message: message(claudeCode) });
    await t.settle();
    await t.command("--refresh");
    expect(t.statuses.every((s) => s === undefined)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(t.getProviderAuth).not.toHaveBeenCalled();
    expect(t.notes).toEqual(["No configured provider reports quota."]);
  });

  it("pulls on model_select with the provider's auth", async () => {
    const fetch = vi.fn(async (target: { auth?: () => Promise<unknown> }) => {
      await target.auth?.();
      return observation(NOW, [window("7d", NOW, { used: 0.5 })]);
    });
    const t = await setup({ adapter: fakeAdapter(fetch) });
    await t.emit("model_select", { model: anthropic, source: "set" });
    await t.settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(t.getProviderAuth).toHaveBeenCalledWith("anthropic");
    expect(t.statuses.at(-1)).toBe("7d 50%");
  });

  it("starts from the cache and does not pull again within the interval", async () => {
    const cache = memoryQuotaCache();
    await cache.write("anthropic", {
      snapshot: {
        ...observation(NOW - 120_000, [
          window("5h", NOW - 120_000, { used: 0.1 }),
        ]),
        account: "anthropic",
        provider: "anthropic",
      },
      lastFetchAt: NOW - 1000,
    });
    const fetch = vi.fn();
    const t = await setup({ adapter: fakeAdapter(fetch), cache });
    await t.emit("session_start", { reason: "startup" });
    await t.settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(t.statuses.at(-1)).toBe("5h 10%");
  });

  it("lists every configured provider with an adapter in /quota", async () => {
    const t = await setup({ available: [anthropic, claudeCode, codex] });
    await t.emit("after_provider_response", {
      status: 200,
      headers: { "x-used": "0.23" },
    });
    await t.command("");
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toBe(
      [
        "anthropic",
        "  5h  23%  resets 14:00  (headers, 0s ago)",
        "",
        "openai-codex",
        "  no data yet",
      ].join("\n"),
    );
  });

  it("pulls every provider with /quota --refresh and reports failures", async () => {
    const fetch = vi.fn((target: { provider: string }) =>
      target.provider === "anthropic"
        ? Promise.resolve(observation(NOW, [window("5h", NOW, { used: 0.4 })]))
        : Promise.reject(new Error("HTTP 500")),
    );
    const t = await setup({
      adapter: fakeAdapter(fetch),
      available: [anthropic, codex],
    });
    await t.command("--refresh");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(t.notes[0]).toContain("anthropic\n  5h  40%  (endpoint, 0s ago)");
    expect(t.notes[0]).toContain(
      "openai-codex\n  no data yet\n  refresh failed: HTTP 500",
    );
  });

  it("never fails an event when an adapter throws", async () => {
    const adapter = fakeAdapter();
    adapter.fromHeaders = () => {
      throw new Error("bad header");
    };
    const t = await setup({ adapter });
    await expect(
      t.emit("after_provider_response", { status: 200, headers: {} }),
    ).resolves.toBe(undefined);
  });

  it("survives a session replaced while a pull runs", async () => {
    let finish: (value: undefined) => void = () => undefined;
    const fetch = vi.fn(
      () =>
        new Promise<undefined>((resolve) => {
          finish = resolve;
        }),
    );
    const t = await setup({ adapter: fakeAdapter(fetch) });
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      await t.emit("session_start", { reason: "startup" });
      await t.settle();
      expect(fetch).toHaveBeenCalledTimes(1);
      const stale = () => {
        throw new Error("stale context");
      };
      Object.defineProperty(t.ctx, "hasUI", { get: stale });
      Object.defineProperty(t.ctx, "model", { get: stale });
      finish(undefined);
      await t.settle();
      await t.settle();
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    expect(rejections).toEqual([]);
  });

  it("accepts -r for --refresh", async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(observation(NOW, [window("5h", NOW, { used: 0.4 })])),
    );
    const t = await setup({ adapter: fakeAdapter(fetch) });
    await t.command("-r");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("tells when the usage endpoint is rate limited", async () => {
    const fetch = vi.fn(() =>
      Promise.reject(new QuotaRateLimitError(3_600_000)),
    );
    const stored = memoryQuotaCache();
    const slowCache: QuotaCache = {
      read: (account) => stored.read(account),
      write: (account, entry) =>
        new Promise((resolve) =>
          setTimeout(() => {
            resolve(stored.write(account, entry));
          }, 50),
        ),
    };
    const t = await setup({ adapter: fakeAdapter(fetch), cache: slowCache });
    await t.command("--refresh");
    expect(t.notes[0]).toContain("usage endpoint rate limited until 13:00");
  });

  it("shows the reset of the exhausted window", async () => {
    const adapterObservation = observation(NOW, [
      window("5h", NOW, { used: 0.2, resetsAt: RESET }),
      window("7d", NOW, {
        used: 1,
        status: "exhausted",
        resetsAt: new Date(2026, 11, 12, 9, 30).getTime(),
      }),
    ]);
    const fetch = vi.fn(() => Promise.resolve(adapterObservation));
    const t = await setup({
      adapter: fakeAdapter(fetch),
      model: codex,
      available: [codex],
    });
    await t.emit("model_select", { model: codex, source: "set" });
    await t.settle();
    expect(t.statuses.at(-1)).toBe(
      "5h 20% · 7d 100% exhausted (resets 12-12 09:30)",
    );
  });

  it("stores the cache in pi's agent directory by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-quota-agent-"));
    agentDir.mockReturnValue(dir);
    try {
      const t = await setup({ defaultPath: true });
      await t.emit("after_provider_response", {
        status: 200,
        headers: { "x-used": "0.23" },
      });
      await vi.waitFor(async () => {
        const text = await readFile(join(dir, CACHE_FILE_NAME), "utf8");
        expect(text).toContain('"anthropic"');
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("with the built-in adapters", () => {
    const codexWs = fakeModel({
      provider: "openai-codex",
      id: "gpt-5",
      api: "openai-codex-responses",
      baseUrl: "https://chatgpt.com/backend-api",
    });

    it("reads Anthropic subscription headers into the footer", async () => {
      const { headers } = headerFixture("anthropic/unified-headers-200.json");
      const t = await setup({ builtin: true, oauth: true });
      await t.emit("after_provider_response", { status: 200, headers });
      expect(t.statuses.at(-1)).toBe("5h 42% · 7d 13%");
    });

    it("reads the Codex WebSocket event", async () => {
      const t = await setup({
        builtin: true,
        oauth: true,
        model: codexWs,
        available: [codexWs],
      });
      await t.emit("provider_stream_event", {
        provider: codexWs.provider,
        api: codexWs.api,
        model: codexWs.id,
        data: fixture("codex/rate-limits-event.json"),
      });
      expect(t.statuses.at(-1)).toMatch(/^1h 42%/);
    });

    it("stays silent for pi-claude-code with its placeholder key", async () => {
      const t = await setup({
        builtin: true,
        oauth: true,
        model: claudeCode,
        available: [claudeCode],
      });
      t.getProviderAuth.mockResolvedValue({
        auth: { apiKey: "external-process" },
      });
      await t.emit("session_start", { reason: "startup" });
      await t.emit("message_end", {
        message: message(claudeCode, {
          diagnostics: [
            {
              type: "claude-code.rate-limit",
              timestamp: NOW,
              details: { status: "allowed", rateLimitType: "five_hour" },
            },
          ],
        }),
      });
      await t.settle();
      await t.command("--refresh");
      expect(t.statuses.every((s) => s === undefined)).toBe(true);
      expect(t.getProviderAuth).not.toHaveBeenCalled();
      expect(t.notes).toEqual(["No configured provider reports quota."]);
    });
  });
});
