import type { QuotaCache, QuotaCacheEntry } from "./types.ts";

export function memoryQuotaCache(): QuotaCache {
  const entries = new Map<string, QuotaCacheEntry>();
  return {
    read(account) {
      const entry = entries.get(account);
      return Promise.resolve(entry && structuredClone(entry));
    },
    write(account, entry) {
      entries.set(account, structuredClone(entry));
      return Promise.resolve();
    },
  };
}
