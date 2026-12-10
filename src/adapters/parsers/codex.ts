import type {
  QuotaBalance,
  QuotaObservation,
  QuotaWindow,
} from "../../core/types.ts";
import {
  buildObservation,
  compact,
  durationId,
  finiteNumber,
  fraction,
  getJson,
  isRecord,
  lowerCaseHeaders,
  nonEmptyString,
  parseTimestamp,
  percentPrecision,
  pickHeaders,
  safely,
  usedStatus,
} from "./parse.ts";

export const CODEX_HOST = "chatgpt.com";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

const JWT_CLAIM_PATH = "https://api.openai.com/auth";
const DEFAULT_LIMIT = "codex";

interface RawWindow {
  usedPercent: unknown;
  durationMs: number | undefined;
  resetsAt: number | undefined;
}

function normalizeLimitId(name: string): string {
  return name.trim().toLowerCase().replaceAll("-", "_");
}

const DEFAULT_SLOT_MS = { primary: 5 * 3_600_000, secondary: 7 * 86_400_000 };

function codexWindow(
  limit: string,
  slot: "primary" | "secondary",
  raw: RawWindow,
  observedAt: number,
  source: QuotaWindow["source"],
): QuotaWindow | undefined {
  const percent = finiteNumber(raw.usedPercent);
  if (percent === undefined) return undefined;
  const known =
    raw.durationMs !== undefined && raw.durationMs > 0
      ? raw.durationMs
      : undefined;
  const durationMs =
    known ?? (limit === DEFAULT_LIMIT ? DEFAULT_SLOT_MS[slot] : undefined);
  if (durationMs === undefined) return undefined;
  const base = durationId(durationMs);
  const used = fraction(percent);
  return compact<QuotaWindow>({
    id: limit === DEFAULT_LIMIT ? base : `${limit}:${base}`,
    observedAt,
    source,
    kind: "rolling",
    durationMs,
    scope: limit === DEFAULT_LIMIT ? undefined : { feature: limit },
    used,
    precision: percentPrecision(raw.usedPercent),
    resetsAt: raw.resetsAt,
    status: usedStatus(used),
  });
}

function markReached(
  windows: QuotaWindow[],
  details: Record<string, unknown> | undefined,
): void {
  if (details?.["limit_reached"] !== true && details?.["allowed"] !== false) {
    return;
  }
  const fullest = windows.reduce<QuotaWindow | undefined>(
    (max, w) =>
      max === undefined || (w.used ?? 0) > (max.used ?? 0) ? w : max,
    undefined,
  );
  if (fullest) fullest.status = "exhausted";
}

function creditsBalance(value: unknown): QuotaBalance | undefined {
  if (!isRecord(value)) return undefined;
  const hasCredits = value["has_credits"];
  const unlimited = value["unlimited"];
  if (typeof hasCredits !== "boolean" && typeof unlimited !== "boolean")
    return undefined;
  return compact<QuotaBalance>({
    id: "credits",
    unit: "credits",
    remaining: finiteNumber(value["balance"]),
    unlimited: typeof unlimited === "boolean" ? unlimited : undefined,
    enabled: typeof hasCredits === "boolean" ? hasCredits : undefined,
  });
}

function headerBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return undefined;
}

export const parseCodexHeaders = safely(
  (
    headers: Record<string, string>,
    observedAt: number = Date.now(),
  ): QuotaObservation | undefined => {
    const h = lowerCaseHeaders(headers);
    const families = new Set<string>([DEFAULT_LIMIT]);
    for (const key of Object.keys(h)) {
      const match = /^x-(.+)-primary-used-percent$/.exec(key);
      if (match?.[1]) families.add(normalizeLimitId(match[1]));
    }
    const windows: QuotaWindow[] = [];
    for (const family of families) {
      const prefix = `x-${family.replaceAll("_", "-")}`;
      for (const slot of ["primary", "secondary"] as const) {
        const minutes = finiteNumber(h[`${prefix}-${slot}-window-minutes`]);
        const resetAfter = finiteNumber(
          h[`${prefix}-${slot}-reset-after-seconds`],
        );
        const w = codexWindow(
          family,
          slot,
          {
            usedPercent: h[`${prefix}-${slot}-used-percent`],
            durationMs: minutes === undefined ? undefined : minutes * 60_000,
            resetsAt:
              parseTimestamp(h[`${prefix}-${slot}-reset-at`]) ??
              (resetAfter === undefined
                ? undefined
                : observedAt + resetAfter * 1000),
          },
          observedAt,
          "headers",
        );
        if (w) windows.push(w);
      }
    }
    const hasCredits = headerBool(h["x-codex-credits-has-credits"]);
    const unlimited = headerBool(h["x-codex-credits-unlimited"]);
    const credits =
      hasCredits === undefined || unlimited === undefined
        ? undefined
        : creditsBalance({
            has_credits: hasCredits,
            unlimited,
            balance: h["x-codex-credits-balance"],
          });
    return buildObservation("headers", observedAt, windows, {
      plan: nonEmptyString(h["x-codex-plan-type"]),
      balances: credits ? [credits] : [],
      raw: pickHeaders(h, "x-codex-"),
    });
  },
);

function eventWindow(value: unknown): RawWindow | undefined {
  if (!isRecord(value)) return undefined;
  const minutes = finiteNumber(value["window_minutes"]);
  return {
    usedPercent: value["used_percent"],
    durationMs: minutes === undefined ? undefined : minutes * 60_000,
    resetsAt: parseTimestamp(value["reset_at"]),
  };
}

export const parseCodexRateLimitsEvent = safely(
  (
    data: unknown,
    observedAt: number = Date.now(),
  ): QuotaObservation | undefined => {
    if (!isRecord(data) || data["type"] !== "codex.rate_limits")
      return undefined;
    const details = isRecord(data["rate_limits"])
      ? data["rate_limits"]
      : undefined;
    const limitName =
      nonEmptyString(data["metered_limit_name"]) ??
      nonEmptyString(data["limit_name"]);
    const limit = limitName ? normalizeLimitId(limitName) : DEFAULT_LIMIT;
    const windows: QuotaWindow[] = [];
    for (const slot of ["primary", "secondary"] as const) {
      const raw = eventWindow(details?.[slot]);
      const w = raw && codexWindow(limit, slot, raw, observedAt, "stream");
      if (w) windows.push(w);
    }
    markReached(windows, details);
    const credits = creditsBalance(data["credits"]);
    return buildObservation("stream", observedAt, windows, {
      plan: nonEmptyString(data["plan_type"]),
      balances: credits ? [credits] : [],
      raw: data,
    });
  },
);

function usageWindow(
  value: unknown,
  observedAt: number,
): RawWindow | undefined {
  if (!isRecord(value)) return undefined;
  const seconds = finiteNumber(value["limit_window_seconds"]);
  const resetAfter = finiteNumber(value["reset_after_seconds"]);
  return {
    usedPercent: value["used_percent"],
    durationMs: seconds === undefined ? undefined : seconds * 1000,
    resetsAt:
      parseTimestamp(value["reset_at"]) ??
      (resetAfter === undefined ? undefined : observedAt + resetAfter * 1000),
  };
}

function usageLimitWindows(
  limit: string,
  details: unknown,
  observedAt: number,
): QuotaWindow[] {
  if (!isRecord(details)) return [];
  const windows: QuotaWindow[] = [];
  for (const [slot, key] of [
    ["primary", "primary_window"],
    ["secondary", "secondary_window"],
  ] as const) {
    const raw = usageWindow(details[key], observedAt);
    const w = raw && codexWindow(limit, slot, raw, observedAt, "endpoint");
    if (w) windows.push(w);
  }
  markReached(windows, details);
  return windows;
}

export const parseCodexUsage = safely(
  (
    payload: unknown,
    observedAt: number = Date.now(),
  ): QuotaObservation | undefined => {
    if (!isRecord(payload)) return undefined;
    const windows = usageLimitWindows(
      DEFAULT_LIMIT,
      payload["rate_limit"],
      observedAt,
    );
    const additional = Array.isArray(payload["additional_rate_limits"])
      ? (payload["additional_rate_limits"] as unknown[])
      : [];
    for (const item of additional) {
      if (!isRecord(item)) continue;
      const name =
        nonEmptyString(item["metered_feature"]) ??
        nonEmptyString(item["limit_name"]);
      if (!name || normalizeLimitId(name) === DEFAULT_LIMIT) continue;
      windows.push(
        ...usageLimitWindows(
          normalizeLimitId(name),
          item["rate_limit"],
          observedAt,
        ),
      );
    }
    const credits = creditsBalance(payload["credits"]);
    return buildObservation("endpoint", observedAt, windows, {
      plan: nonEmptyString(payload["plan_type"]),
      balances: credits ? [credits] : [],
      raw: payload,
    });
  },
);

export function codexAccountId(token: string): string | undefined {
  try {
    const part = token.split(".")[1];
    if (!part) return undefined;
    const payload: unknown = JSON.parse(
      Buffer.from(part, "base64url").toString("utf8"),
    );
    if (!isRecord(payload)) return undefined;
    const claims = payload[JWT_CLAIM_PATH];
    return isRecord(claims)
      ? nonEmptyString(claims["chatgpt_account_id"])
      : undefined;
  } catch {
    return undefined;
  }
}

export async function fetchCodexUsage(
  token: string,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<QuotaObservation | undefined> {
  const accountId = codexAccountId(token);
  const payload = await getJson(
    CODEX_USAGE_URL,
    {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(accountId ? { "chatgpt-account-id": accountId } : {}),
    },
    signal,
  );
  return parseCodexUsage(payload, now());
}
