import { describe, expect, test } from "vite-plus/test";

import {
  codexAccountId,
  parseCodexHeaders,
  parseCodexRateLimitsEvent,
  parseCodexUsage,
} from "./codex.ts";
import { fixture, headerFixture } from "./fixture.ts";

const NOW = 1_788_840_000_000;

function jwt(payload: unknown): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

describe("parseCodexHeaders", () => {
  test("reads both windows, extra limit families, credits and plan", () => {
    const { headers } = headerFixture("codex/headers-sse.json");
    const obs = parseCodexHeaders(headers, NOW);
    expect(obs?.plan).toBe("team");
    expect(obs?.windows).toEqual([
      {
        id: "5h",
        observedAt: NOW,
        source: "headers",
        kind: "rolling",
        durationMs: 300 * 60_000,
        used: 0.22,
        precision: 0.01,
        resetsAt: 1_788_852_525_000,
        status: "ok",
      },
      {
        id: "7d",
        observedAt: NOW,
        source: "headers",
        kind: "rolling",
        durationMs: 10_080 * 60_000,
        used: 0.125,
        precision: 0.001,
        resetsAt: 1_789_300_000_000,
        status: "ok",
      },
      {
        id: "codex_bengalfox:5h",
        observedAt: NOW,
        source: "headers",
        kind: "rolling",
        durationMs: 300 * 60_000,
        scope: { feature: "codex_bengalfox" },
        used: 0.8,
        precision: 0.01,
        status: "ok",
      },
    ]);
    expect(obs?.balances).toEqual([
      {
        id: "credits",
        unit: "credits",
        remaining: 9.99,
        unlimited: false,
        enabled: true,
      },
    ]);
    expect(obs?.raw).toMatchObject({ "x-codex-plan-type": "team" });
  });

  test("derives the reset from reset-after-seconds", () => {
    const obs = parseCodexHeaders(
      {
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-reset-after-seconds": "600",
      },
      NOW,
    );
    expect(obs?.windows).toEqual([
      expect.objectContaining({
        id: "5h",
        durationMs: 5 * 3_600_000,
        used: 1,
        resetsAt: NOW + 600_000,
        status: "exhausted",
      }),
    ]);
  });

  test.each([
    ["no headers", {}],
    [
      "garbage values",
      {
        "x-codex-primary-used-percent": "NaN",
        "x-codex-credits-has-credits": "yes",
        "x-codex-credits-unlimited": "false",
      },
    ],
    ["only a plan", { "x-codex-plan-type": "plus" }],
  ])("yields nothing for %s", (_, headers: Record<string, string>) => {
    expect(parseCodexHeaders(headers, NOW)).toBeUndefined();
  });
});

describe("parseCodexRateLimitsEvent", () => {
  test("reads the WebSocket event", () => {
    const event = fixture("codex/rate-limits-event.json");
    const obs = parseCodexRateLimitsEvent(event, NOW);
    expect(obs).toEqual({
      observedAt: NOW,
      source: "stream",
      plan: "plus",
      windows: [
        {
          id: "1h",
          observedAt: NOW,
          source: "stream",
          kind: "rolling",
          durationMs: 3_600_000,
          used: 0.42,
          precision: 0.01,
          resetsAt: 1_700_000_000_000,
          status: "ok",
        },
      ],
      balances: [
        {
          id: "credits",
          unit: "credits",
          remaining: 123,
          unlimited: false,
          enabled: true,
        },
      ],
      raw: event,
    });
  });

  test("prefixes the windows of a metered limit", () => {
    const obs = parseCodexRateLimitsEvent(
      {
        type: "codex.rate_limits",
        metered_limit_name: "codex-other",
        rate_limits: {
          limit_reached: true,
          primary: { used_percent: 96, window_minutes: 300 },
        },
      },
      NOW,
    );
    expect(obs?.windows).toEqual([
      expect.objectContaining({
        id: "codex_other:5h",
        scope: { feature: "codex_other" },
        status: "exhausted",
      }),
    ]);
  });

  test("skips a metered limit without a window length", () => {
    expect(
      parseCodexRateLimitsEvent(
        {
          type: "codex.rate_limits",
          metered_limit_name: "codex_other",
          rate_limits: { primary: { used_percent: 10 } },
        },
        NOW,
      ),
    ).toBeUndefined();
  });

  test.each([
    ["another event", { type: "response.created", response: {} }],
    ["no rate limits", { type: "codex.rate_limits", rate_limits: null }],
    [
      "wrong field types",
      {
        type: "codex.rate_limits",
        rate_limits: { primary: { used_percent: "a lot" }, secondary: 5 },
        credits: { balance: 3 },
      },
    ],
    ["null", null],
    ["a string", "codex.rate_limits"],
  ])("yields nothing for %s", (_, data: unknown) => {
    expect(parseCodexRateLimitsEvent(data, NOW)).toBeUndefined();
  });
});

describe("parseCodexUsage", () => {
  test("reads windows, additional limits and credits", () => {
    const payload = fixture("codex/wham-usage.json");
    const obs = parseCodexUsage(payload, NOW);
    expect(obs?.plan).toBe("pro");
    expect(obs?.raw).toBe(payload);
    expect(obs?.windows).toEqual([
      {
        id: "5h",
        observedAt: NOW,
        source: "endpoint",
        kind: "rolling",
        durationMs: 18_000_000,
        used: 0.62,
        precision: 0.01,
        resetsAt: 1_793_085_600_000,
        status: "ok",
      },
      expect.objectContaining({ id: "7d", used: 0.31, precision: 0.01 }),
      expect.objectContaining({
        id: "codex_spark:5h",
        used: 0.04,
        scope: { feature: "codex_spark" },
      }),
    ]);
    expect(obs?.balances).toEqual([
      {
        id: "credits",
        unit: "credits",
        remaining: 1250,
        unlimited: false,
        enabled: true,
      },
    ]);
  });

  test("marks the fullest window of a reached limit exhausted", () => {
    const obs = parseCodexUsage(
      {
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: { used_percent: 97, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 40, limit_window_seconds: 604800 },
        },
      },
      NOW,
    );
    expect(obs?.windows.map((w) => [w.id, w.status])).toEqual([
      ["5h", "exhausted"],
      ["7d", "ok"],
    ]);
  });

  test("skips an additional limit that repeats the default one", () => {
    const obs = parseCodexUsage(
      {
        rate_limit: {
          primary_window: { used_percent: 10, limit_window_seconds: 18000 },
        },
        additional_rate_limits: [
          {
            metered_feature: "codex",
            rate_limit: {
              primary_window: { used_percent: 90, limit_window_seconds: 18000 },
            },
          },
        ],
      },
      NOW,
    );
    expect(obs?.windows.map((w) => [w.id, w.used])).toEqual([["5h", 0.1]]);
  });

  test("reads a minimal payload without credits", () => {
    const obs = parseCodexUsage(fixture("codex/wham-usage-minimal.json"), NOW);
    expect(obs?.windows.map((w) => [w.id, w.used])).toEqual([
      ["5h", 0.12],
      ["7d", 0.71],
    ]);
    expect(obs?.balances).toBeUndefined();
  });

  test.each([
    ["null", null],
    ["an empty object", {}],
    ["a plan only", { plan_type: "plus", rate_limit: null }],
    [
      "wrong field types",
      {
        rate_limit: { primary_window: "x", secondary_window: [1] },
        additional_rate_limits: { a: 1 },
        credits: "lots",
      },
    ],
    [
      "additional limits of the wrong shape",
      { additional_rate_limits: [null, 1, { rate_limit: {} }] },
    ],
  ])("yields nothing for %s", (_, payload: unknown) => {
    expect(parseCodexUsage(payload, NOW)).toBeUndefined();
  });
});

describe("codexAccountId", () => {
  test("reads the ChatGPT account id from the access token", () => {
    const token = jwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" },
    });
    expect(codexAccountId(token)).toBe("acct_123");
  });

  test.each(["", "not-a-jwt", "a.b.c", jwt({ sub: "x" })])(
    "yields nothing for %j",
    (token) => {
      expect(codexAccountId(token)).toBeUndefined();
    },
  );
});
