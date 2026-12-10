import { describe, expect, test } from "vite-plus/test";

import { mergeCacheEntry, mergeSnapshot } from "./merge.ts";
import { window } from "./testing.ts";
import type { QuotaSnapshot } from "./types.ts";

function snapshot(fields: Partial<QuotaSnapshot>): QuotaSnapshot {
  return {
    account: "a",
    provider: "p",
    observedAt: 0,
    source: "endpoint",
    windows: [],
    ...fields,
  };
}

describe("mergeSnapshot", () => {
  test("keeps the used fraction of the last pull when a message only updates status and reset", () => {
    const pulled = snapshot({
      observedAt: 1000,
      windows: [
        window("5h", 1000, { used: 0.4, precision: 0.01, resetsAt: 9000 }),
      ],
    });
    const message = snapshot({
      observedAt: 2000,
      source: "message",
      windows: [
        window("5h", 2000, {
          source: "message",
          status: "warning",
          resetsAt: 9500,
        }),
      ],
    });

    const merged = mergeSnapshot(pulled, message);

    expect(merged.windows).toEqual([
      {
        id: "5h",
        kind: "rolling",
        observedAt: 2000,
        source: "message",
        used: 0.4,
        precision: 0.01,
        resetsAt: 9500,
        status: "warning",
      },
    ]);
    expect(merged.source).toBe("message");
    expect(merged.observedAt).toBe(2000);
  });

  test("keeps windows seen in only one source", () => {
    const merged = mergeSnapshot(
      snapshot({ windows: [window("7d", 0, { used: 0.2 })] }),
      snapshot({ observedAt: 5, windows: [window("5h", 5, { used: 0.1 })] }),
    );

    expect(merged.windows.map((w) => w.id)).toEqual(["7d", "5h"]);
  });

  test("lets an older observation fill fields without overriding newer ones", () => {
    const merged = mergeSnapshot(
      snapshot({
        observedAt: 2000,
        provider: "newer",
        windows: [window("5h", 2000, { used: 0.5 })],
      }),
      snapshot({
        observedAt: 1000,
        provider: "older",
        plan: "max",
        windows: [window("5h", 1000, { used: 0.1, resetsAt: 7000 })],
      }),
    );

    expect(merged.provider).toBe("newer");
    expect(merged.observedAt).toBe(2000);
    expect(merged.plan).toBe("max");
    expect(merged.windows[0]).toMatchObject({
      used: 0.5,
      resetsAt: 7000,
      observedAt: 2000,
    });
  });

  test("merges balances by id with the newest fields", () => {
    const merged = mergeSnapshot(
      snapshot({
        balances: [
          { id: "credits", unit: "credits", remaining: 10, limit: 50 },
        ],
      }),
      snapshot({
        observedAt: 1,
        balances: [{ id: "credits", unit: "credits", remaining: 4 }],
      }),
    );

    expect(merged.balances).toEqual([
      { id: "credits", unit: "credits", remaining: 4, limit: 50 },
    ]);
  });
});

describe("mergeCacheEntry", () => {
  test("keeps the latest fetch time and block from both entries", () => {
    const merged = mergeCacheEntry(
      { lastFetchAt: 100, blockedUntil: 900, backoffMs: 800 },
      { lastFetchAt: 300, blockedUntil: 500, backoffMs: 200 },
    );

    expect(merged).toEqual({
      lastFetchAt: 300,
      blockedUntil: 900,
      backoffMs: 800,
    });
  });

  test("merges the snapshots of both entries", () => {
    const merged = mergeCacheEntry(
      { snapshot: snapshot({ windows: [window("7d", 0, { used: 0.2 })] }) },
      {
        snapshot: snapshot({
          observedAt: 5,
          windows: [window("5h", 5, { used: 0.1 })],
        }),
      },
    );

    expect(merged.snapshot?.windows.map((w) => w.id)).toEqual(["7d", "5h"]);
  });

  test("drops a block that a later pull has passed", () => {
    const merged = mergeCacheEntry(
      { lastFetchAt: 100, blockedUntil: 900, backoffMs: 800 },
      { lastFetchAt: 950 },
    );

    expect(merged).toEqual({ lastFetchAt: 950 });
  });
});
