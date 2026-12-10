import type { Api, AuthResult, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";

import { QuotaRateLimitError } from "../core/errors.ts";
import { fakeModel } from "../core/testing.ts";
import type { QuotaAdapter, QuotaAuthType } from "../core/types.ts";
import {
  anthropicApiKey,
  anthropicOAuth,
  builtinQuotaAdapters,
  codex,
  openaiApiKey,
} from "./index.ts";
import { fixture, headerFixture } from "./parsers/fixture.ts";

const anthropicModel = fakeModel();
const codexModel = fakeModel({
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
});
const openaiModel = fakeModel({
  api: "openai-responses",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
});

function pick(
  model: Model<Api> | undefined,
  authType?: QuotaAuthType,
  provider = "conn-123456789012",
): string | undefined {
  const input = {
    provider,
    ...(model ? { model } : {}),
    ...(authType ? { authType } : {}),
  };
  return builtinQuotaAdapters.find((a) => a.matches(input))?.id;
}

function target(adapter: QuotaAdapter, apiKey: string | undefined) {
  return {
    account: "acct",
    provider: "conn-1",
    auth: (): Promise<AuthResult | undefined> =>
      Promise.resolve(apiKey === undefined ? undefined : { auth: { apiKey } }),
    adapter,
  };
}

function mockFetch(response: Response) {
  const fn = vi.fn((_url: string, _init?: RequestInit) =>
    Promise.resolve(response),
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}

const CODEX_TOKEN = `e30.${Buffer.from(
  JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_9" },
  }),
).toString("base64url")}.sig`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("matching", () => {
  test("picks the adapter by api, host and auth type", () => {
    expect(pick(anthropicModel, "oauth")).toBe("anthropic-oauth");
    expect(pick(anthropicModel, "api_key")).toBe("anthropic-apikey");
    expect(pick(codexModel, "oauth")).toBe("codex");
    expect(pick(codexModel)).toBe("codex");
    expect(pick(openaiModel, "api_key")).toBe("openai-apikey");
    expect(
      pick(fakeModel({ ...openaiModel, api: "openai-completions" }), "api_key"),
    ).toBe("openai-apikey");
  });

  test("never reads the provider id", () => {
    for (const provider of ["anthropic", "openai", "openai-codex", "x"]) {
      expect(pick(anthropicModel, "oauth", provider)).toBe("anthropic-oauth");
      expect(pick(undefined, "oauth", provider)).toBeUndefined();
    }
  });

  test("matches codex only on the ChatGPT host and not with an API key", () => {
    const proxy = fakeModel({
      ...codexModel,
      baseUrl: "https://llm.corp.example/v1",
    });
    expect(pick(proxy, "oauth")).toBeUndefined();
    expect(pick(codexModel, "api_key")).toBeUndefined();
  });

  test("matches nothing for other hosts, apis or unknown auth", () => {
    expect(pick(anthropicModel)).toBeUndefined();
    expect(
      pick(fakeModel({ baseUrl: "https://proxy.example.com" }), "oauth"),
    ).toBeUndefined();
    expect(
      pick(fakeModel({ baseUrl: "not a url" }), "api_key"),
    ).toBeUndefined();
    expect(pick(openaiModel, "oauth")).toBeUndefined();
    expect(
      pick(fakeModel({ api: "claude-code-stream-json" }), "oauth"),
    ).toBeUndefined();
  });
});

describe("channels", () => {
  test("each adapter reads its own headers", () => {
    const unified = headerFixture("anthropic/unified-headers-200.json");
    const apiKey = headerFixture("anthropic/apikey-headers.json");
    const codexHeaders = headerFixture("codex/headers-sse.json");
    const openai = headerFixture("openai/apikey-headers.json");
    expect(anthropicOAuth.fromHeaders?.(unified, anthropicModel)).toBeDefined();
    expect(
      anthropicOAuth.fromHeaders?.(apiKey, anthropicModel),
    ).toBeUndefined();
    expect(anthropicApiKey.fromHeaders?.(apiKey, anthropicModel)).toBeDefined();
    expect(codex.fromHeaders?.(codexHeaders, codexModel)).toBeDefined();
    expect(openaiApiKey.fromHeaders?.(openai, openaiModel)).toBeDefined();
    expect(openaiApiKey.fromHeaders?.(apiKey, openaiModel)).toBeUndefined();
  });

  test("codex reads the stream event", () => {
    expect(
      codex.fromStreamEvent?.(
        fixture("codex/rate-limits-event.json"),
        codexModel,
      ),
    ).toMatchObject({ source: "stream" });
    expect(
      codex.fromStreamEvent?.({ type: "response.completed" }, codexModel),
    ).toBeUndefined();
  });

  test("adapters with fetch set a minimum fetch interval", () => {
    for (const adapter of builtinQuotaAdapters) {
      if (adapter.fetch) expect(adapter.minFetchIntervalMs).toBeGreaterThan(0);
    }
  });
});

describe("anthropicOAuth.fetch", () => {
  test("pulls the usage endpoint with an OAuth token", async () => {
    const fn = mockFetch(Response.json(fixture("anthropic/oauth-usage.json")));
    const t = target(anthropicOAuth, "sk-ant-oat01-secret");
    const obs = await anthropicOAuth.fetch?.(t, new AbortController().signal);
    expect(obs?.windows.length).toBeGreaterThan(0);
    const [url, init] = fn.mock.calls[0] ?? [];
    expect(url).toBe("https://api.anthropic.com/api/oauth/usage");
    expect(init?.headers).toMatchObject({
      authorization: "Bearer sk-ant-oat01-secret",
      "anthropic-beta": "oauth-2025-04-20",
    });
  });

  test.each([undefined, "sk-ant-api03-key", "external-process"])(
    "does not pull with key %j",
    async (key) => {
      const fn = mockFetch(Response.json({}));
      const t = target(anthropicOAuth, key);
      expect(
        await anthropicOAuth.fetch?.(t, new AbortController().signal),
      ).toBeUndefined();
      expect(fn).not.toHaveBeenCalled();
    },
  );

  test("throws QuotaRateLimitError on 429 with retry-after", async () => {
    mockFetch(
      new Response("{}", { status: 429, headers: { "retry-after": "120" } }),
    );
    const t = target(anthropicOAuth, "sk-ant-oat01-secret");
    const error: unknown = await anthropicOAuth
      .fetch?.(t, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QuotaRateLimitError);
    expect((error as QuotaRateLimitError).retryAfterMs).toBe(120_000);
  });

  test("rejects on other HTTP errors", async () => {
    mockFetch(new Response("nope", { status: 401 }));
    const t = target(anthropicOAuth, "sk-ant-oat01-secret");
    await expect(
      anthropicOAuth.fetch?.(t, new AbortController().signal),
    ).rejects.toThrow("HTTP 401");
  });

  test("yields nothing for a malformed body", async () => {
    mockFetch(Response.json({ five_hour: "x" }));
    const t = target(anthropicOAuth, "sk-ant-oat01-secret");
    expect(
      await anthropicOAuth.fetch?.(t, new AbortController().signal),
    ).toBeUndefined();
  });
});

describe("codex.fetch", () => {
  test("pulls wham/usage with the ChatGPT account id", async () => {
    const fn = mockFetch(Response.json(fixture("codex/wham-usage.json")));
    const claims = Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_9" },
      }),
    ).toString("base64url");
    const token = `e30.${claims}.sig`;
    const obs = await codex.fetch?.(
      target(codex, token),
      new AbortController().signal,
    );
    expect(obs?.plan).toBe("pro");
    const [url, init] = fn.mock.calls[0] ?? [];
    expect(url).toBe("https://chatgpt.com/backend-api/wham/usage");
    expect(init?.headers).toMatchObject({
      authorization: `Bearer ${token}`,
      "chatgpt-account-id": "acct_9",
    });
  });

  test.each([undefined, "sk-proxy-key", "a.b.c"])(
    "does not pull with key %j",
    async (key) => {
      const fn = mockFetch(Response.json({}));
      expect(
        await codex.fetch?.(target(codex, key), new AbortController().signal),
      ).toBeUndefined();
      expect(fn).not.toHaveBeenCalled();
    },
  );

  test("yields nothing for a body that is not JSON", async () => {
    mockFetch(new Response("<html>challenge</html>", { status: 200 }));
    expect(
      await codex.fetch?.(
        target(codex, CODEX_TOKEN),
        new AbortController().signal,
      ),
    ).toBeUndefined();
  });

  test("throws QuotaRateLimitError on 429 without retry-after", async () => {
    mockFetch(new Response("", { status: 429 }));
    const error: unknown = await codex
      .fetch?.(target(codex, CODEX_TOKEN), new AbortController().signal)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QuotaRateLimitError);
    expect((error as QuotaRateLimitError).retryAfterMs).toBeUndefined();
  });
});
