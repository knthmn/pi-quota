import type { QuotaObservation, QuotaWindow } from "../../core/types.ts";
import {
  buildObservation,
  finiteNumber,
  lowerCaseHeaders,
  pickHeaders,
  safely,
  tokenBucketWindow,
} from "./parse.ts";

export const OPENAI_HOST = "api.openai.com";

const UNITS_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseOpenAIResetDuration(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const numeric = finiteNumber(trimmed);
  if (numeric !== undefined) return numeric * 1000;
  const pattern = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gy;
  let total = 0;
  let consumed = 0;
  for (const match of trimmed.matchAll(pattern)) {
    const unit = UNITS_MS[match[2] ?? ""];
    if (unit === undefined) return undefined;
    total += Number(match[1]) * unit;
    consumed += match[0].length;
  }
  return consumed === trimmed.length && consumed > 0 ? total : undefined;
}

const BUCKETS = [
  { name: "requests", id: "rpm", unit: "requests" },
  { name: "tokens", id: "tpm", unit: "tokens" },
] as const;

export const parseOpenAIRateLimitHeaders = safely(
  (
    headers: Record<string, string>,
    observedAt: number = Date.now(),
  ): QuotaObservation | undefined => {
    const h = lowerCaseHeaders(headers);
    const windows: QuotaWindow[] = [];
    for (const bucket of BUCKETS) {
      const resetMs = parseOpenAIResetDuration(
        h[`x-ratelimit-reset-${bucket.name}`],
      );
      const w = tokenBucketWindow(
        bucket.id,
        bucket.unit,
        finiteNumber(h[`x-ratelimit-limit-${bucket.name}`]),
        finiteNumber(h[`x-ratelimit-remaining-${bucket.name}`]),
        resetMs === undefined ? undefined : observedAt + resetMs,
        observedAt,
      );
      if (w) windows.push(w);
    }
    return buildObservation("headers", observedAt, windows, {
      raw: pickHeaders(h, "x-ratelimit-"),
    });
  },
);
