import type { Api, Model } from "@earendil-works/pi-ai";

import { parseRetryAfter, QuotaRateLimitError } from "../../core/errors.ts";
import type {
  QuotaAmount,
  QuotaObservation,
  QuotaSource,
  QuotaWindow,
} from "../../core/types.ts";

export type HeaderMap = Record<string, string>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

export function parseTimestamp(value: unknown): number | undefined {
  const numeric = finiteNumber(value);
  if (numeric !== undefined) {
    if (numeric <= 0) return undefined;
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export function lowerCaseHeaders(headers: unknown): HeaderMap {
  const result: HeaderMap = {};
  if (!isRecord(headers)) return result;
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") result[key.toLowerCase()] = value;
  }
  return result;
}

export function pickHeaders(headers: HeaderMap, prefix: string): HeaderMap {
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => key.startsWith(prefix)),
  );
}

export function hostOf(baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== "string") return undefined;
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function hasHost(model: Model<Api> | undefined, host: string): boolean {
  return model !== undefined && hostOf(model.baseUrl) === host;
}

export function fraction(percent: number): number {
  return Math.min(1, Math.max(0, percent / 100));
}

export function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function durationId(durationMs: number): string {
  const minutes = durationMs / 60_000;
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

export function buildObservation(
  source: QuotaSource,
  observedAt: number,
  windows: QuotaWindow[],
  fields: Loose<Partial<QuotaObservation>> = {},
): QuotaObservation | undefined {
  const balances = fields.balances ?? [];
  if (windows.length === 0 && balances.length === 0) return undefined;
  const result: QuotaObservation = { observedAt, source, windows };
  if (fields.plan !== undefined) result.plan = fields.plan;
  if (balances.length > 0) result.balances = balances;
  if (fields.raw !== undefined) result.raw = fields.raw;
  return result;
}

export type Loose<T> = { [K in keyof T]: T[K] | undefined };

export function compact<T extends object>(value: Loose<T>): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as T;
}

export function safely<A extends unknown[], R>(
  fn: (...args: A) => R | undefined,
): (...args: A) => R | undefined {
  return (...args) => {
    try {
      return fn(...args);
    } catch {
      return undefined;
    }
  };
}

export async function getJson(
  url: string,
  headers: HeaderMap,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(url, { headers, signal });
  if (response.status === 429) {
    throw new QuotaRateLimitError(
      parseRetryAfter(response.headers.get("retry-after")),
    );
  }
  if (!response.ok) {
    throw new Error(`Quota endpoint answered HTTP ${String(response.status)}`);
  }
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
}

function decimalPlaces(value: unknown): number {
  const text = typeof value === "number" ? String(value) : String(value).trim();
  const digits = /^-?\d+(?:\.(\d+))?$/.exec(text)?.[1]?.length ?? 0;
  return Math.min(digits, 6);
}

export function percentPrecision(value: unknown): number {
  return 10 ** -(decimalPlaces(value) + 2);
}

export function fractionPrecision(value: unknown): number {
  const places = decimalPlaces(value);
  return places === 0 ? 0.01 : 10 ** -places;
}

export function usedStatus(used: number): "ok" | "exhausted" {
  return used >= 1 ? "exhausted" : "ok";
}

export function tokenBucketWindow(
  id: string,
  unit: "tokens" | "requests",
  limit: number | undefined,
  remaining: number | undefined,
  resetsAt: number | undefined,
  observedAt: number,
): QuotaWindow | undefined {
  if (limit === undefined && remaining === undefined) return undefined;
  const used =
    limit !== undefined && remaining !== undefined
      ? Math.max(0, limit - remaining)
      : undefined;
  return compact<QuotaWindow>({
    id,
    observedAt,
    source: "headers",
    kind: "token-bucket",
    durationMs: 60_000,
    used:
      used !== undefined && limit !== undefined && limit > 0
        ? clampFraction(used / limit)
        : undefined,
    amount: compact<QuotaAmount>({ unit, limit, remaining, used }),
    resetsAt,
    status:
      remaining === undefined ? undefined : remaining <= 0 ? "exhausted" : "ok",
  });
}
