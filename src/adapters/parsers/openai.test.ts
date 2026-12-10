import { describe, expect, test } from "vite-plus/test";

import { headerFixture } from "./fixture.ts";
import {
  parseOpenAIRateLimitHeaders,
  parseOpenAIResetDuration,
} from "./openai.ts";

const NOW = 1_788_840_000_000;

describe("parseOpenAIRateLimitHeaders", () => {
  test("reads the request and token buckets", () => {
    const { headers } = headerFixture("openai/apikey-headers.json");
    const obs = parseOpenAIRateLimitHeaders(headers, NOW);
    expect(obs?.windows).toEqual([
      {
        id: "rpm",
        observedAt: NOW,
        source: "headers",
        kind: "token-bucket",
        durationMs: 60_000,
        used: 1 / 3500,
        amount: { unit: "requests", limit: 3500, remaining: 3499, used: 1 },
        resetsAt: NOW + 17,
        status: "ok",
      },
      {
        id: "tpm",
        observedAt: NOW,
        source: "headers",
        kind: "token-bucket",
        durationMs: 60_000,
        used: 15 / 90_000,
        amount: { unit: "tokens", limit: 90_000, remaining: 89_985, used: 15 },
        resetsAt: NOW + 360_000,
        status: "ok",
      },
    ]);
  });

  test.each([
    ["no headers", {}],
    ["garbage", { "x-ratelimit-limit-requests": "many" }],
  ])("yields nothing for %s", (_, headers: Record<string, string>) => {
    expect(parseOpenAIRateLimitHeaders(headers, NOW)).toBeUndefined();
  });
});

describe("parseOpenAIResetDuration", () => {
  test.each([
    ["17ms", 17],
    ["1s", 1000],
    ["6m0s", 360_000],
    ["1h2m3.5s", 3_723_500],
    ["2", 2000],
  ])("parses %s", (value, expected) => {
    expect(parseOpenAIResetDuration(value)).toBe(expected);
  });

  test.each(["", "soon", "5x", "1s junk", undefined])("rejects %j", (value) => {
    expect(parseOpenAIResetDuration(value)).toBeUndefined();
  });
});
