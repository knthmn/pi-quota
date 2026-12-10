import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { observation, window } from "../../core/testing.ts";
import type { QuotaSnapshot } from "../../core/types.ts";
import { fileQuotaCache } from "./file-cache.ts";

const fsFaults = vi.hoisted(() => ({
  readFile: undefined as string | undefined,
  staleOnce: undefined as string | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: (...args: Parameters<typeof fs.readFile>) =>
      args[0] === fsFaults.readFile
        ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }))
        : fs.readFile(...args),
    stat: async (path: string) => {
      const stats = await fs.stat(path);
      if (path === fsFaults.staleOnce) {
        fsFaults.staleOnce = undefined;
        stats.mtimeMs = 0;
      }
      return stats;
    },
  };
});

function snapshot(
  account: string,
  observedAt: number,
  used: number,
): QuotaSnapshot {
  return {
    ...observation(observedAt, [window("5h", observedAt, { used })]),
    account,
    provider: account,
  };
}

let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-quota-cache-"));
  path = join(dir, "nested", "pi-quota-cache.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("fileQuotaCache", () => {
  it("reads nothing before the file exists", async () => {
    await expect(fileQuotaCache(path).read("anthropic")).resolves.toBe(
      undefined,
    );
  });

  it("writes and reads entries per account", async () => {
    const cache = fileQuotaCache(path);
    await cache.write("anthropic", { snapshot: snapshot("anthropic", 1, 0.2) });
    await cache.write("openai-codex", { lastFetchAt: 5 });
    expect(await cache.read("anthropic")).toEqual({
      snapshot: snapshot("anthropic", 1, 0.2),
    });
    expect(await cache.read("openai-codex")).toEqual({ lastFetchAt: 5 });
    const file = JSON.parse(await readFile(path, "utf8")) as unknown;
    expect(file).toMatchObject({ version: 1 });
  });

  it("merges a write with what another process stored", async () => {
    const a = fileQuotaCache(path);
    const b = fileQuotaCache(path);
    await a.write("anthropic", {
      snapshot: snapshot("anthropic", 10, 0.3),
      lastFetchAt: 10,
      blockedUntil: Date.now() + 60_000,
      backoffMs: 60_000,
    });
    await b.write("anthropic", { snapshot: snapshot("anthropic", 5, 0.1) });
    const entry = await a.read("anthropic");
    expect(entry?.snapshot?.windows[0]?.used).toBe(0.3);
    expect(entry?.lastFetchAt).toBe(10);
    expect(entry?.blockedUntil).toBeGreaterThan(Date.now());
  });

  it("drops a block that a later pull has passed", async () => {
    const cache = fileQuotaCache(path);
    await cache.write("anthropic", {
      lastFetchAt: 1,
      blockedUntil: 5,
      backoffMs: 60_000,
    });
    await cache.write("anthropic", { lastFetchAt: 6 });
    expect(await cache.read("anthropic")).toEqual({ lastFetchAt: 6 });
  });

  it("drops stored fields with the wrong shape", async () => {
    const flat = join(dir, "pi-quota-cache.json");
    await writeFile(
      flat,
      JSON.stringify({
        version: 1,
        accounts: { anthropic: { lastFetchAt: "x" }, codex: 3 },
      }),
    );
    const cache = fileQuotaCache(flat);
    expect(await cache.read("anthropic")).toEqual({});
    expect(await cache.read("codex")).toBe(undefined);
    await cache.write("anthropic", { lastFetchAt: 2 });
    expect(await cache.read("anthropic")).toEqual({ lastFetchAt: 2 });
  });

  it("treats an invalid file as empty and replaces it", async () => {
    const cache = fileQuotaCache(path);
    await cache.write("anthropic", { lastFetchAt: 1 });
    await writeFile(path, "{ not json");
    expect(await cache.read("anthropic")).toBe(undefined);
    await cache.write("anthropic", { lastFetchAt: 2 });
    expect(await cache.read("anthropic")).toEqual({ lastFetchAt: 2 });
  });

  it("writes nothing when the file cannot be read", async () => {
    const cache = fileQuotaCache(path);
    await cache.write("openai-codex", { lastFetchAt: 1 });
    const before = await readFile(path, "utf8");
    fsFaults.readFile = path;
    try {
      await expect(
        cache.write("anthropic", { lastFetchAt: 2 }),
      ).rejects.toThrow("EIO");
    } finally {
      fsFaults.readFile = undefined;
    }
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("puts back a lock that turned fresh during a takeover", async () => {
    const flat = join(dir, "pi-quota-cache.json");
    await writeFile(`${flat}.lock`, "fresh-holder");
    fsFaults.staleOnce = `${flat}.lock`;
    const cache = fileQuotaCache(flat, {
      lockStaleMs: 60_000,
      lockTimeoutMs: 100,
    });
    await expect(cache.write("anthropic", { lastFetchAt: 1 })).rejects.toThrow(
      "Timed out",
    );
    expect(await readFile(`${flat}.lock`, "utf8")).toBe("fresh-holder");
    expect((await readdir(dir)).filter((f) => f.endsWith(".stale"))).toEqual(
      [],
    );
  });

  it("leaves a file of a newer version alone", async () => {
    const flat = join(dir, "pi-quota-cache.json");
    const newer = JSON.stringify({ version: 2, data: {} });
    await writeFile(flat, newer);
    const cache = fileQuotaCache(flat);
    await cache.write("anthropic", { lastFetchAt: 1 });
    expect(await readFile(flat, "utf8")).toBe(newer);
    expect(await cache.read("anthropic")).toBe(undefined);
  });

  it("waits for a live lock and leaves it in place", async () => {
    const flat = join(dir, "pi-quota-cache.json");
    const slow = fileQuotaCache(flat, { lockStaleMs: 0 });
    await slow.write("anthropic", { lastFetchAt: 1 });
    await writeFile(`${flat}.lock`, "someone-else");
    await fileQuotaCache(flat, { lockStaleMs: 60_000, lockTimeoutMs: 50 })
      .write("anthropic", { lastFetchAt: 2 })
      .catch(() => undefined);
    expect(await readFile(`${flat}.lock`, "utf8")).toBe("someone-else");
    expect(await slow.read("anthropic")).toEqual({ lastFetchAt: 1 });
  });

  it("takes over a stale lock", async () => {
    const cache = fileQuotaCache(path, { lockStaleMs: 0 });
    await cache.write("anthropic", { lastFetchAt: 1 });
    await writeFile(`${path}.lock`, "");
    await cache.write("anthropic", { lastFetchAt: 2 });
    expect(await cache.read("anthropic")).toEqual({ lastFetchAt: 2 });
  });

  it("keeps the file valid with parallel writers in one process", async () => {
    const caches = Array.from({ length: 4 }, () => fileQuotaCache(path));
    await Promise.all(
      caches.flatMap((cache, i) =>
        Array.from({ length: 10 }, (_, j) =>
          cache.write(`account-${String(i)}`, { lastFetchAt: j }),
        ),
      ),
    );
    const file = JSON.parse(await readFile(path, "utf8")) as {
      accounts: Record<string, unknown>;
    };
    expect(Object.keys(file.accounts).sort()).toEqual([
      "account-0",
      "account-1",
      "account-2",
      "account-3",
    ]);
    for (const entry of Object.values(file.accounts)) {
      expect(entry).toEqual({ lastFetchAt: 9 });
    }
  });

  it("keeps the file valid with two processes writing at once", async () => {
    const moduleUrl = pathToFileURL(
      join(import.meta.dirname, "file-cache.ts"),
    ).href;
    const script = `
      const { fileQuotaCache } = await import(${JSON.stringify(moduleUrl)});
      const [path, account] = process.argv.slice(1);
      const cache = fileQuotaCache(path, { lockTimeoutMs: 30000 });
      await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          cache.write(account + "-" + (i % 5), { lastFetchAt: i }),
        ),
      );
    `;
    const run = (account: string) =>
      new Promise<number | null>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", script, path, account],
          { stdio: ["ignore", "ignore", "inherit"] },
        );
        child.on("error", reject);
        child.on("exit", resolve);
      });
    const codes = await Promise.all([run("a"), run("b")]);
    expect(codes).toEqual([0, 0]);
    const text = await readFile(path, "utf8");
    const file = JSON.parse(text) as { accounts: Record<string, unknown> };
    const expected: Record<string, unknown> = {};
    for (const account of ["a", "b"]) {
      for (let k = 0; k < 5; k++) {
        expected[`${account}-${String(k)}`] = { lastFetchAt: 20 + k };
      }
    }
    expect(file.accounts).toEqual(expected);
  }, 60_000);
});
