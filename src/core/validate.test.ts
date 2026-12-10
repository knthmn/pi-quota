import { expect, test } from "vite-plus/test";

import { window } from "./testing.ts";
import { parseCacheEntry } from "./validate.ts";

function snapshot(fields: Record<string, unknown>) {
  return {
    account: "a",
    provider: "p",
    observedAt: 1,
    source: "endpoint",
    windows: [],
    ...fields,
  };
}

test("keeps a valid cache entry", () => {
  const entry = {
    lastFetchAt: 1,
    blockedUntil: 2,
    backoffMs: 3,
    snapshot: snapshot({
      plan: "max",
      raw: { any: "thing" },
      windows: [
        window("5h", 1, {
          used: 0.2,
          precision: 0.01,
          resetsAt: 5,
          durationMs: 10,
          status: "ok",
          enforced: true,
          scope: { models: ["opus"], feature: "chat" },
          amount: { unit: "tokens", limit: 10, remaining: 8, used: 2 },
        }),
      ],
      balances: [
        {
          id: "credits",
          unit: "credits",
          remaining: 1,
          used: 2,
          limit: 3,
          unlimited: false,
          enabled: true,
        },
      ],
    }),
  };

  expect(parseCacheEntry(entry)).toEqual(entry);
});

test("drops a malformed snapshot and malformed numbers", () => {
  expect(parseCacheEntry(null)).toBeUndefined();
  expect(
    parseCacheEntry({
      lastFetchAt: "x",
      backoffMs: -1,
      snapshot: { account: "a", provider: "p", observedAt: 1 },
    }),
  ).toEqual({});
});

test("drops malformed windows, balances and optional fields", () => {
  const entry = parseCacheEntry({
    snapshot: snapshot({
      windows: [
        { id: 5, observedAt: 1, source: "endpoint", kind: "rolling" },
        { id: "x", observedAt: 1, source: "endpoint", kind: "weekly" },
        {
          ...window("5h", 1),
          used: "lots",
          resetsAt: {},
          status: "fine",
          scope: { models: [1] },
          amount: { unit: "bananas" },
        },
      ],
      balances: [
        { id: "credits", unit: "gold" },
        { id: "usd", unit: "usd", remaining: "a lot" },
      ],
    }),
  });

  expect(entry?.snapshot?.windows).toEqual([{ ...window("5h", 1), scope: {} }]);
  expect(entry?.snapshot?.balances).toEqual([{ id: "usd", unit: "usd" }]);
});
