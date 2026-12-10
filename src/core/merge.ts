import type {
  QuotaBalance,
  QuotaCacheEntry,
  QuotaSnapshot,
  QuotaWindow,
} from "./types.ts";

function definedFields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as Partial<T>;
}

function mergeWindow(a: QuotaWindow, b: QuotaWindow): QuotaWindow {
  const [older, newer] = b.observedAt >= a.observedAt ? [a, b] : [b, a];
  return { ...older, ...definedFields(newer) };
}

function mergeById<T extends { id: string }>(
  older: readonly T[],
  newer: readonly T[],
  merge: (a: T, b: T) => T,
): T[] {
  const result = new Map<string, T>();
  for (const item of older) result.set(item.id, item);
  for (const item of newer) {
    const existing = result.get(item.id);
    result.set(item.id, existing ? merge(existing, item) : item);
  }
  return [...result.values()];
}

export function mergeSnapshot(
  previous: QuotaSnapshot | undefined,
  next: QuotaSnapshot,
): QuotaSnapshot {
  if (!previous) return next;
  const [older, newer] =
    next.observedAt >= previous.observedAt
      ? [previous, next]
      : [next, previous];
  const windows = mergeById(older.windows, newer.windows, mergeWindow);
  const balances = mergeById<QuotaBalance>(
    older.balances ?? [],
    newer.balances ?? [],
    (a, b) => ({ ...a, ...definedFields(b) }),
  );
  const merged: QuotaSnapshot = {
    account: next.account,
    provider: newer.provider,
    observedAt: newer.observedAt,
    source: newer.source,
    windows,
  };
  const plan = newer.plan ?? older.plan;
  if (plan !== undefined) merged.plan = plan;
  if (balances.length > 0) merged.balances = balances;
  const raw = newer.raw ?? older.raw;
  if (raw !== undefined) merged.raw = raw;
  return merged;
}

function maxDefined(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

export function mergeCacheEntry(
  a: QuotaCacheEntry | undefined,
  b: QuotaCacheEntry | undefined,
): QuotaCacheEntry {
  const result: QuotaCacheEntry = {};
  const snapshot = b?.snapshot
    ? mergeSnapshot(a?.snapshot, b.snapshot)
    : a?.snapshot;
  if (snapshot) result.snapshot = snapshot;
  const lastFetchAt = maxDefined(a?.lastFetchAt, b?.lastFetchAt);
  if (lastFetchAt !== undefined) result.lastFetchAt = lastFetchAt;
  const blockedUntil = maxDefined(a?.blockedUntil, b?.blockedUntil);
  if (
    blockedUntil !== undefined &&
    (lastFetchAt === undefined || blockedUntil > lastFetchAt)
  ) {
    result.blockedUntil = blockedUntil;
    const backoffMs =
      blockedUntil === b?.blockedUntil ? b.backoffMs : a?.backoffMs;
    if (backoffMs !== undefined) result.backoffMs = backoffMs;
  }
  return result;
}
