import type {
  QuotaAmount,
  QuotaBalance,
  QuotaCacheEntry,
  QuotaSnapshot,
  QuotaSource,
  QuotaWindow,
} from "./types.ts";

type Fields = Record<string, unknown>;

const sources = ["endpoint", "headers", "stream", "message"] as const;
const kinds = ["rolling", "fixed", "token-bucket", "calendar"] as const;
const statuses = ["ok", "warning", "exhausted"] as const;
const amountUnits = ["tokens", "requests", "usd", "credits"] as const;
const balanceUnits = ["usd", "credits"] as const;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function oneOf<T extends string>(
  allowed: readonly T[],
  value: unknown,
): value is T {
  return (allowed as readonly unknown[]).includes(value);
}

function copy<T extends object>(
  target: T,
  source: Fields,
  keys: readonly (keyof T & string)[],
  valid: (value: unknown) => boolean,
): void {
  for (const key of keys) {
    const value = source[key];
    if (valid(value)) Object.assign(target, { [key]: value });
  }
}

const isBoolean = (value: unknown) => typeof value === "boolean";
const isString = (value: unknown) => typeof value === "string";

function parseAmount(value: unknown): QuotaAmount | undefined {
  if (!isRecord(value) || !oneOf(amountUnits, value["unit"])) return undefined;
  const amount: QuotaAmount = { unit: value["unit"] };
  copy(amount, value, ["limit", "remaining", "used"], isNumber);
  return amount;
}

function parseScope(value: unknown): QuotaWindow["scope"] {
  if (!isRecord(value)) return undefined;
  const scope: NonNullable<QuotaWindow["scope"]> = {};
  const models = value["models"];
  if (Array.isArray(models) && models.every(isString)) {
    scope.models = models;
  }
  copy(scope, value, ["feature"], isString);
  return scope;
}

function parseWindow(value: unknown): QuotaWindow | undefined {
  if (!isRecord(value)) return undefined;
  const { id, observedAt, source, kind } = value;
  if (
    typeof id !== "string" ||
    !isNumber(observedAt) ||
    !oneOf(sources, source) ||
    !oneOf(kinds, kind)
  ) {
    return undefined;
  }
  const window: QuotaWindow = { id, observedAt, source, kind };
  copy(
    window,
    value,
    ["durationMs", "used", "precision", "resetsAt"],
    isNumber,
  );
  copy(window, value, ["enforced"], isBoolean);
  if (oneOf(statuses, value["status"])) window.status = value["status"];
  const scope = parseScope(value["scope"]);
  if (scope) window.scope = scope;
  const amount = parseAmount(value["amount"]);
  if (amount) window.amount = amount;
  return window;
}

function parseBalance(value: unknown): QuotaBalance | undefined {
  if (!isRecord(value)) return undefined;
  const { id, unit } = value;
  if (typeof id !== "string" || !oneOf(balanceUnits, unit)) return undefined;
  const balance: QuotaBalance = { id, unit };
  copy(balance, value, ["remaining", "used", "limit"], isNumber);
  copy(balance, value, ["unlimited", "enabled"], isBoolean);
  return balance;
}

function present<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function parseSnapshot(value: unknown): QuotaSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const { account, provider, observedAt, source, windows, balances } = value;
  if (
    typeof account !== "string" ||
    typeof provider !== "string" ||
    !isNumber(observedAt) ||
    !oneOf<QuotaSource>(sources, source) ||
    !Array.isArray(windows)
  ) {
    return undefined;
  }
  const snapshot: QuotaSnapshot = {
    account,
    provider,
    observedAt,
    source,
    windows: windows.map(parseWindow).filter(present),
  };
  copy(snapshot, value, ["plan"], isString);
  if (Array.isArray(balances)) {
    snapshot.balances = balances.map(parseBalance).filter(present);
  }
  if (value["raw"] !== undefined) snapshot.raw = value["raw"];
  return snapshot;
}

export function parseCacheEntry(value: unknown): QuotaCacheEntry | undefined {
  if (!isRecord(value)) return undefined;
  const entry: QuotaCacheEntry = {};
  const snapshot = parseSnapshot(value["snapshot"]);
  if (snapshot) entry.snapshot = snapshot;
  copy(entry, value, ["lastFetchAt", "blockedUntil"], isNumber);
  const backoffMs = value["backoffMs"];
  if (isNumber(backoffMs) && backoffMs > 0) entry.backoffMs = backoffMs;
  return entry;
}
