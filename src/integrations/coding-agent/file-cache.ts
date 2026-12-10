import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname } from "node:path";

import { mergeCacheEntry } from "../../core/merge.ts";
import type { QuotaCache, QuotaCacheEntry } from "../../core/types.ts";
import { parseCacheEntry } from "../../core/validate.ts";

export interface FileQuotaCacheOptions {
  lockStaleMs?: number;
  lockTimeoutMs?: number;
}

interface CacheFile {
  version: 1;
  accounts: Record<string, unknown>;
}

const LOCK_RETRY_MS = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error["code"] === "string"
    ? error["code"]
    : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const EMPTY_FILE = (): CacheFile => ({ version: 1, accounts: {} });

async function loadCacheFile(path: string): Promise<CacheFile | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return EMPTY_FILE();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return EMPTY_FILE();
  }
  if (!isRecord(parsed)) return EMPTY_FILE();
  const version = parsed["version"];
  if (typeof version === "number" && version > 1) return undefined;
  if (version !== 1 || !isRecord(parsed["accounts"])) return EMPTY_FILE();
  return { version: 1, accounts: parsed["accounts"] };
}

async function readLockToken(lockPath: string): Promise<string | undefined> {
  try {
    return await readFile(lockPath, "utf8");
  } catch {
    return undefined;
  }
}

async function removeLockIf(lockPath: string, token: string): Promise<void> {
  const current = Buffer.from((await readLockToken(lockPath)) ?? "");
  const expected = Buffer.from(token);
  if (
    current.length === expected.length &&
    timingSafeEqual(current, expected)
  ) {
    await rm(lockPath, { force: true });
  }
}

async function takeOverStaleLock(
  lockPath: string,
  staleMs: number,
): Promise<void> {
  const moved = `${lockPath}.${randomUUID()}.stale`;
  await rename(lockPath, moved);
  try {
    const { mtimeMs } = await stat(moved);
    if (Date.now() - mtimeMs <= staleMs) await link(moved, lockPath);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  } finally {
    await rm(moved, { force: true });
  }
}

async function acquireLock(
  lockPath: string,
  staleMs: number,
  timeoutMs: number,
): Promise<() => Promise<void>> {
  const token = `${String(process.pid)}:${randomUUID()}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(token, "utf8");
      } finally {
        await handle.close();
      }
      return () => removeLockIf(lockPath, token);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    try {
      const { mtimeMs } = await stat(lockPath);
      if (Date.now() - mtimeMs > staleMs) {
        await takeOverStaleLock(lockPath, staleMs);
        continue;
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for the lock ${lockPath}`);
    }
    await sleep(LOCK_RETRY_MS + randomInt(LOCK_RETRY_MS));
  }
}

async function writeAtomically(path: string, text: string): Promise<void> {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temp, "w", 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export function fileQuotaCache(
  path: string,
  options: FileQuotaCacheOptions = {},
): QuotaCache {
  const lockPath = `${path}.lock`;
  const staleMs = options.lockStaleMs ?? 10_000;
  const timeoutMs = options.lockTimeoutMs ?? 5_000;
  let queue: Promise<void> = Promise.resolve();

  async function update(
    account: string,
    entry: QuotaCacheEntry,
  ): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const release = await acquireLock(lockPath, staleMs, timeoutMs);
    try {
      const file = await loadCacheFile(path);
      if (!file) return;
      file.accounts[account] = mergeCacheEntry(
        parseCacheEntry(file.accounts[account]),
        entry,
      );
      await writeAtomically(path, `${JSON.stringify(file, null, 2)}\n`);
    } finally {
      await release();
    }
  }

  return {
    async read(account) {
      const file = await loadCacheFile(path).catch(() => undefined);
      return parseCacheEntry(file?.accounts[account]);
    },
    write(account, entry) {
      const next = queue.then(() => update(account, entry));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}
