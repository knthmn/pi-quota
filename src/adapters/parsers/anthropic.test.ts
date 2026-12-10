import { describe, expect, test } from "vite-plus/test";

import { mergeSnapshot } from "../../core/merge.ts";
import type { QuotaObservation, QuotaSnapshot } from "../../core/types.ts";
import {
  isAnthropicOAuthToken,
  parseAnthropicRateLimitHeaders,
  parseAnthropicUnifiedHeaders,
  parseAnthropicUsage,
} from "./anthropic.ts";
import { fixture, headerFixture } from "./fixture.ts";

const NOW = 1_788_840_000_000;

describe("parseAnthropicUnifiedHeaders", () => {
  test("reads the 5h, 7d and overage windows of a 200", () => {
    const { headers } = headerFixture("anthropic/unified-headers-200.json");
    const obs = parseAnthropicUnifiedHeaders(headers, NOW);
    expect(obs?.source).toBe("headers");
    expect(obs?.windows).toEqual([
      {
        id: "5h",
        observedAt: NOW,
        source: "headers",
        kind: "rolling",
        durationMs: 5 * 3_600_000,
        used: 0.42,
        precision: 0.01,
        resetsAt: 1_788_852_525_000,
        status: "ok",
      },
      {
        id: "7d",
        observedAt: NOW,
        source: "headers",
        kind: "rolling",
        durationMs: 7 * 86_400_000,
        used: 0.13,
        precision: 0.01,
        resetsAt: 1_789_300_000_000,
        status: "ok",
      },
      {
        id: "overage",
        observedAt: NOW,
        source: "headers",
        kind: "calendar",
        enforced: false,
      },
    ]);
    expect(obs?.raw).toMatchObject({
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
    });
    expect(obs?.raw).not.toHaveProperty("content-type");
  });

  test("marks a rejected window and a surpassed threshold on a 429", () => {
    const { headers } = headerFixture("anthropic/unified-headers-429.json");
    const obs = parseAnthropicUnifiedHeaders(headers, NOW);
    const byId = new Map(obs?.windows.map((w) => [w.id, w]));
    expect(byId.get("5h")).toMatchObject({ used: 1, status: "exhausted" });
    expect(byId.get("7d")).toMatchObject({ used: 0.81, status: "warning" });
    expect(byId.get("overage")).toMatchObject({
      status: "ok",
      enforced: true,
      resetsAt: 1_790_000_000_000,
    });
  });

  test("upgrades an allowed window with a surpassed threshold to warning", () => {
    const obs = parseAnthropicUnifiedHeaders(
      {
        "anthropic-ratelimit-unified-7d-status": "allowed",
        "anthropic-ratelimit-unified-7d-utilization": "0.8",
        "anthropic-ratelimit-unified-7d-surpassed-threshold": "0.75",
      },
      NOW,
    );
    expect(obs?.windows[0]).toMatchObject({ id: "7d", status: "warning" });
  });

  test("falls back to the overall status and reset for the representative claim", () => {
    const obs = parseAnthropicUnifiedHeaders(
      {
        "Anthropic-Ratelimit-Unified-Status": "rejected",
        "Anthropic-Ratelimit-Unified-Reset": "1788852525",
        "Anthropic-Ratelimit-Unified-Representative-Claim": "seven_day",
      },
      NOW,
    );
    expect(obs?.windows).toEqual([
      expect.objectContaining({
        id: "7d",
        status: "exhausted",
        resetsAt: 1_788_852_525_000,
      }),
    ]);
  });

  test("keeps spent overage exhausted", () => {
    const obs = parseAnthropicUnifiedHeaders(
      {
        "anthropic-ratelimit-unified-overage-status": "rejected",
        "anthropic-ratelimit-unified-overage-disabled-reason": "out_of_credits",
      },
      NOW,
    );
    expect(obs?.windows[0]).toMatchObject({
      id: "overage",
      status: "exhausted",
      enforced: true,
    });
  });

  test("reads a 429 on the Opus weekly claim", () => {
    const obs = parseAnthropicUnifiedHeaders(
      {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": "1788852525",
        "anthropic-ratelimit-unified-representative-claim": "seven_day_opus",
      },
      NOW,
    );
    expect(obs?.windows).toEqual([
      expect.objectContaining({
        id: "7d:opus",
        scope: { models: ["opus"] },
        status: "exhausted",
        resetsAt: 1_788_852_525_000,
      }),
    ]);
  });

  test.each([
    ["no headers", {}],
    ["unrelated headers", { "content-type": "application/json" }],
    [
      "garbage values",
      {
        "anthropic-ratelimit-unified-5h-utilization": "lots",
        "anthropic-ratelimit-unified-5h-status": "maybe",
        "anthropic-ratelimit-unified-5h-reset": "soon",
      },
    ],
  ])("yields nothing for %s", (_, headers: Record<string, string>) => {
    expect(parseAnthropicUnifiedHeaders(headers, NOW)).toBeUndefined();
  });

  test("ignores an unreadable reset but keeps the reading", () => {
    const obs = parseAnthropicUnifiedHeaders(
      {
        "anthropic-ratelimit-unified-5h-utilization": "0.5",
        "anthropic-ratelimit-unified-5h-reset": "soon",
      },
      NOW,
    );
    expect(obs?.windows[0]).not.toHaveProperty("resetsAt");
    expect(obs?.windows[0]?.used).toBe(0.5);
  });

  test("does not throw on input that is not an object", () => {
    expect(
      parseAnthropicUnifiedHeaders(
        null as unknown as Record<string, string>,
        NOW,
      ),
    ).toBeUndefined();
  });
});

describe("parseAnthropicRateLimitHeaders", () => {
  test("reads the token buckets of an API key response", () => {
    const { headers } = headerFixture("anthropic/apikey-headers.json");
    const obs = parseAnthropicRateLimitHeaders(headers, NOW);
    expect(obs?.windows.map((w) => w.id)).toEqual([
      "rpm",
      "tpm",
      "itpm",
      "otpm",
    ]);
    expect(obs?.windows[0]).toEqual({
      id: "rpm",
      observedAt: NOW,
      source: "headers",
      kind: "token-bucket",
      durationMs: 60_000,
      used: 1 / 4000,
      amount: { unit: "requests", limit: 4000, remaining: 3999, used: 1 },
      resetsAt: Date.parse("2025-06-27T02:31:22Z"),
      status: "ok",
    });
    expect(obs?.windows[2]?.amount).toEqual({
      unit: "tokens",
      limit: 20_000_000,
      remaining: 20_000_000,
      used: 0,
    });
  });

  test("marks an empty bucket exhausted", () => {
    const obs = parseAnthropicRateLimitHeaders(
      {
        "anthropic-ratelimit-requests-limit": "50",
        "anthropic-ratelimit-requests-remaining": "0",
      },
      NOW,
    );
    expect(obs?.windows[0]).toMatchObject({ used: 1, status: "exhausted" });
  });

  test("ignores unified headers and garbage", () => {
    const { headers } = headerFixture("anthropic/unified-headers-200.json");
    expect(parseAnthropicRateLimitHeaders(headers, NOW)).toBeUndefined();
    expect(
      parseAnthropicRateLimitHeaders(
        { "anthropic-ratelimit-tokens-limit": "many" },
        NOW,
      ),
    ).toBeUndefined();
  });
});

describe("parseAnthropicUsage", () => {
  test("reads windows, model-scoped weeks and extra usage", () => {
    const payload = fixture("anthropic/oauth-usage.json");
    const obs = parseAnthropicUsage(payload, NOW);
    expect(obs?.source).toBe("endpoint");
    expect(obs?.raw).toBe(payload);
    const byId = new Map(obs?.windows.map((w) => [w.id, w]));
    expect([...byId.keys()].sort()).toEqual(
      ["5h", "7d", "7d:fable", "7d:opus", "7d:sonnet"].sort(),
    );
    expect(byId.get("5h")).toEqual({
      id: "5h",
      observedAt: NOW,
      source: "endpoint",
      kind: "rolling",
      durationMs: 5 * 3_600_000,
      used: 0.623,
      precision: 0.001,
      resetsAt: Date.parse("2026-10-27T07:20:00.282668+00:00"),
      status: "ok",
    });
    expect(byId.get("7d")).toMatchObject({
      used: 0.314,
      precision: 0.001,
      status: "ok",
    });
    expect(byId.get("7d:opus")).toMatchObject({
      used: 0.12,
      scope: { models: ["opus"] },
    });
    expect(byId.get("7d:sonnet")).toMatchObject({
      used: 0.045,
      precision: 0.001,
    });
    expect(byId.get("7d:fable")).toMatchObject({
      used: 0.05,
      precision: 0.01,
      scope: { models: ["fable"] },
    });
    expect(obs?.balances).toEqual([
      {
        id: "extra_usage",
        unit: "usd",
        used: 3.25,
        limit: 20,
        remaining: 16.75,
        enabled: true,
      },
    ]);
  });

  test("turns model names into stable ids", () => {
    const obs = parseAnthropicUsage(
      {
        seven_day_opus: { utilization: 12, resets_at: null },
        limits: [
          {
            kind: "weekly_scoped",
            percent: 14,
            scope: { model: { id: null, display_name: "Opus 4.1" } },
          },
          {
            kind: "weekly_scoped",
            percent: 3,
            scope: { model: { id: null, display_name: "Big Model 2" } },
          },
          {
            kind: "weekly_scoped",
            percent: 4,
            scope: { model: { id: "mdl_01ABC", display_name: "Fable" } },
          },
        ],
      },
      NOW,
    );
    expect(obs?.windows.map((w) => [w.id, w.used])).toEqual([
      ["7d:opus", 0.12],
      ["7d:big_model_2", 0.03],
      ["7d:fable", 0.04],
    ]);
  });

  test("reads a payload without a 5h window", () => {
    const obs = parseAnthropicUsage(
      fixture("anthropic/oauth-usage-minimal.json"),
      NOW,
    );
    expect(obs?.windows.map((w) => w.id)).toEqual(["7d", "7d:fable"]);
    expect(obs?.balances).toBeUndefined();
  });

  test("reads the spend block in minor units", () => {
    const obs = parseAnthropicUsage(
      {
        seven_day: { utilization: 10, resets_at: "2027-01-18T12:00:00Z" },
        extra_usage: { is_enabled: false, credits_ever_enabled: true },
        spend: {
          enabled: false,
          used: { amount_minor: 1234, exponent: 2, currency: "USD" },
        },
      },
      NOW,
    );
    expect(obs?.balances).toEqual([
      { id: "extra_usage", unit: "usd", used: 12.34, enabled: false },
    ]);
  });

  test("keeps no amounts in another currency", () => {
    const obs = parseAnthropicUsage(
      {
        extra_usage: {
          is_enabled: true,
          used_credits: 100,
          monthly_limit: 2000,
          currency: "GBP",
        },
      },
      NOW,
    );
    expect(obs?.balances).toEqual([
      { id: "extra_usage", unit: "usd", enabled: true },
    ]);
  });

  test("marks a full window exhausted", () => {
    const obs = parseAnthropicUsage(
      { five_hour: { utilization: 100, resets_at: null } },
      NOW,
    );
    expect(obs?.windows[0]).toMatchObject({ used: 1, status: "exhausted" });
    expect(obs?.windows[0]).not.toHaveProperty("resetsAt");
  });

  test.each([
    ["null", null],
    ["a string", "oops"],
    ["an array", []],
    ["an empty object", {}],
    [
      "wrong field types",
      {
        five_hour: "62",
        seven_day: { utilization: "high" },
        limits: "none",
        extra_usage: [],
      },
    ],
    ["limits of the wrong shape", { limits: [null, 3, { kind: "session" }] }],
  ])("yields nothing for %s", (_, payload: unknown) => {
    expect(parseAnthropicUsage(payload, NOW)).toBeUndefined();
  });
});

test("isAnthropicOAuthToken checks the sk-ant-oat prefix", () => {
  expect(isAnthropicOAuthToken("sk-ant-oat01-abc")).toBe(true);
  expect(isAnthropicOAuthToken("sk-ant-api03-abc")).toBe(false);
  expect(isAnthropicOAuthToken("external-process")).toBe(false);
  expect(isAnthropicOAuthToken(undefined)).toBe(false);
});

test("leaves the status of a busy window without severity unset", () => {
  const obs = parseAnthropicUsage(
    {
      five_hour: { utilization: 95 },
      seven_day: { utilization: 81 },
      seven_day_opus: { utilization: 10 },
    },
    NOW,
  );
  expect(obs?.windows.map((w) => [w.id, w.status])).toEqual([
    ["5h", undefined],
    ["7d", undefined],
    ["7d:opus", "ok"],
  ]);
});

test("derives header precision from the digits sent", () => {
  const obs = parseAnthropicUnifiedHeaders(
    {
      "anthropic-ratelimit-unified-5h-utilization": "0.4",
      "anthropic-ratelimit-unified-7d-utilization": "0.123",
      "anthropic-ratelimit-unified-overage-utilization": "0",
    },
    NOW,
  );
  expect(obs?.windows.map((w) => w.precision)).toEqual([0.1, 0.001, 0.01]);
});

describe("merging header and endpoint observations", () => {
  function snapshot(obs: QuotaObservation | undefined): QuotaSnapshot {
    if (!obs) throw new Error("no observation");
    return { ...obs, account: "a", provider: "p" };
  }

  test("a later pull clears an exhausted status", () => {
    const { headers } = headerFixture("anthropic/unified-headers-429.json");
    const merged = mergeSnapshot(
      snapshot(parseAnthropicUnifiedHeaders(headers, NOW)),
      snapshot(
        parseAnthropicUsage(
          { five_hour: { utilization: 5, resets_at: null } },
          NOW + 1000,
        ),
      ),
    );
    expect(merged.windows.find((w) => w.id === "5h")).toMatchObject({
      used: 0.05,
      status: "ok",
    });
  });

  test("a precise pull replaces the precision of a header reading", () => {
    const merged = mergeSnapshot(
      snapshot(
        parseAnthropicUnifiedHeaders(
          { "anthropic-ratelimit-unified-7d-utilization": "0.3" },
          NOW,
        ),
      ),
      snapshot(
        parseAnthropicUsage(
          { seven_day: { utilization: 31, utilization_precise: 31.4 } },
          NOW + 1000,
        ),
      ),
    );
    expect(merged.windows[0]).toMatchObject({
      used: 0.314,
      precision: 0.001,
    });
  });
});
