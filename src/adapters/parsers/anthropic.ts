import type {
  QuotaBalance,
  QuotaObservation,
  QuotaWindow,
} from "../../core/types.ts";
import {
  buildObservation,
  clampFraction,
  compact,
  finiteNumber,
  fraction,
  fractionPrecision,
  getJson,
  isRecord,
  lowerCaseHeaders,
  nonEmptyString,
  parseTimestamp,
  percentPrecision,
  pickHeaders,
  safely,
  tokenBucketWindow,
} from "./parse.ts";

export const ANTHROPIC_HOST = "api.anthropic.com";
export const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const UNIFIED = "anthropic-ratelimit-unified-";

type Status = QuotaWindow["status"];

export function isAnthropicOAuthToken(key: unknown): key is string {
  return typeof key === "string" && key.includes("sk-ant-oat");
}

function claimStatus(value: unknown): Status {
  switch (value) {
    case "allowed":
      return "ok";
    case "allowed_warning":
      return "warning";
    case "rejected":
      return "exhausted";
    default:
      return undefined;
  }
}

const CLAIMS: Record<
  string,
  { id: string; durationMs?: number; models?: string[] }
> = {
  five_hour: { id: "5h", durationMs: 5 * HOUR_MS },
  seven_day: { id: "7d", durationMs: 7 * DAY_MS },
  seven_day_opus: { id: "7d:opus", durationMs: 7 * DAY_MS, models: ["opus"] },
  seven_day_sonnet: {
    id: "7d:sonnet",
    durationMs: 7 * DAY_MS,
    models: ["sonnet"],
  },
  overage: { id: "overage" },
};

function unifiedWindow(
  h: Record<string, string>,
  abbrev: string,
  claim: string,
  observedAt: number,
): QuotaWindow | undefined {
  const spec = CLAIMS[claim];
  if (!spec) return undefined;
  const representative = h[`${UNIFIED}representative-claim`] === claim;
  const rawUtilization = h[`${UNIFIED}${abbrev}-utilization`];
  const utilization = finiteNumber(rawUtilization);
  const resetsAt =
    parseTimestamp(h[`${UNIFIED}${abbrev}-reset`]) ??
    (representative ? parseTimestamp(h[`${UNIFIED}reset`]) : undefined);
  let status =
    claimStatus(h[`${UNIFIED}${abbrev}-status`]) ??
    (representative ? claimStatus(h[`${UNIFIED}status`]) : undefined);
  if (
    status === "ok" &&
    finiteNumber(h[`${UNIFIED}${abbrev}-surpassed-threshold`]) !== undefined
  ) {
    status = "warning";
  }
  const isOverage = claim === "overage";
  const disabledReason = isOverage
    ? nonEmptyString(h[`${UNIFIED}overage-disabled-reason`])
    : undefined;
  const disabled =
    disabledReason !== undefined && disabledReason !== "out_of_credits";
  if (disabled) status = undefined;
  if (utilization === undefined && status === undefined && !disabled) {
    return undefined;
  }
  return compact<QuotaWindow>({
    id: spec.id,
    observedAt,
    source: "headers",
    kind: isOverage ? "calendar" : "rolling",
    durationMs: spec.durationMs,
    scope: spec.models ? { models: spec.models } : undefined,
    used: utilization === undefined ? undefined : clampFraction(utilization),
    precision:
      utilization === undefined ? undefined : fractionPrecision(rawUtilization),
    resetsAt,
    status,
    enforced: isOverage ? !disabled : undefined,
  });
}

export const parseAnthropicUnifiedHeaders = safely(
  (
    headers: Record<string, string>,
    observedAt: number = Date.now(),
  ): QuotaObservation | undefined => {
    const h = lowerCaseHeaders(headers);
    const windows: QuotaWindow[] = [];
    const add = (w: QuotaWindow | undefined): void => {
      if (w) windows.push(w);
    };
    add(unifiedWindow(h, "5h", "five_hour", observedAt));
    add(unifiedWindow(h, "7d", "seven_day", observedAt));
    const representative = h[`${UNIFIED}representative-claim`];
    if (
      representative === "seven_day_opus" ||
      representative === "seven_day_sonnet"
    ) {
      add(unifiedWindow(h, representative, representative, observedAt));
    }
    add(unifiedWindow(h, "overage", "overage", observedAt));
    return buildObservation("headers", observedAt, windows, {
      raw: pickHeaders(h, UNIFIED),
    });
  },
);

const BUCKETS: Record<string, { id: string; unit: "tokens" | "requests" }> = {
  requests: { id: "rpm", unit: "requests" },
  tokens: { id: "tpm", unit: "tokens" },
  "input-tokens": { id: "itpm", unit: "tokens" },
  "output-tokens": { id: "otpm", unit: "tokens" },
};

export const parseAnthropicRateLimitHeaders = safely(
  (
    headers: Record<string, string>,
    observedAt: number = Date.now(),
  ): QuotaObservation | undefined => {
    const h = lowerCaseHeaders(headers);
    const windows: QuotaWindow[] = [];
    for (const [name, spec] of Object.entries(BUCKETS)) {
      const prefix = `anthropic-ratelimit-${name}-`;
      const w = tokenBucketWindow(
        spec.id,
        spec.unit,
        finiteNumber(h[`${prefix}limit`]),
        finiteNumber(h[`${prefix}remaining`]),
        parseTimestamp(h[`${prefix}reset`]),
        observedAt,
      );
      if (w) windows.push(w);
    }
    return buildObservation("headers", observedAt, windows, {
      raw: pickHeaders(h, "anthropic-ratelimit-"),
    });
  },
);

const STATUS_RANK = { ok: 0, warning: 1, exhausted: 2 } as const;

function worseStatus(a: Status, b: Status): Status {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return STATUS_RANK[a] >= STATUS_RANK[b] ? a : b;
}

function severityStatus(value: unknown): Status {
  if (value === "normal") return "ok";
  if (typeof value === "string" && value.includes("warn")) return "warning";
  return undefined;
}

function quietBelow(durationMs: number): number {
  return durationMs <= 5 * HOUR_MS ? 0.9 : 0.25;
}

function percentWindow(
  id: string,
  durationMs: number,
  observedAt: number,
  precise: unknown,
  rounded: unknown,
  resetsAt: number | undefined,
  scope: QuotaWindow["scope"],
  severity?: Status,
): QuotaWindow | undefined {
  const preciseValue = finiteNumber(precise);
  const source = preciseValue === undefined ? rounded : precise;
  const percent = preciseValue ?? finiteNumber(rounded);
  if (percent === undefined) return undefined;
  const used = fraction(percent);
  return compact<QuotaWindow>({
    id,
    observedAt,
    source: "endpoint",
    kind: "rolling",
    durationMs,
    scope,
    used,
    precision: percentPrecision(source),
    resetsAt,
    status:
      used >= 1
        ? "exhausted"
        : (severity ?? (used < quietBelow(durationMs) ? "ok" : undefined)),
  });
}

function bucketWindow(
  key: string,
  value: unknown,
  observedAt: number,
): QuotaWindow | undefined {
  if (!isRecord(value)) return undefined;
  let id: string;
  let durationMs: number;
  let scope: QuotaWindow["scope"];
  if (key === "five_hour") {
    id = "5h";
    durationMs = 5 * HOUR_MS;
  } else if (key === "seven_day") {
    id = "7d";
    durationMs = 7 * DAY_MS;
  } else {
    const suffix = /^seven_day_([a-z0-9_]+)$/.exec(key)?.[1];
    if (!suffix) return undefined;
    id = `7d:${suffix}`;
    durationMs = 7 * DAY_MS;
    scope =
      suffix === "opus" || suffix === "sonnet"
        ? { models: [suffix] }
        : { feature: suffix };
  }
  return percentWindow(
    id,
    durationMs,
    observedAt,
    value["utilization_precise"],
    value["utilization"],
    parseTimestamp(value["resets_at"]),
    scope,
  );
}

const MODEL_FAMILIES = ["opus", "sonnet", "haiku"];

function modelSlug(value: unknown): string | undefined {
  const name = nonEmptyString(value)?.toLowerCase();
  if (!name) return undefined;
  const words = name.split(/[^a-z0-9]+/).filter(Boolean);
  const family = MODEL_FAMILIES.find((f) => words.includes(f));
  if (family) return family;
  const slug = words.join("_");
  return slug === "" ? undefined : slug;
}

function limitWindow(
  value: unknown,
  observedAt: number,
): QuotaWindow | undefined {
  if (!isRecord(value)) return undefined;
  const kind = value["kind"];
  const scope = isRecord(value["scope"]) ? value["scope"] : undefined;
  const model = scope && isRecord(scope["model"]) ? scope["model"] : undefined;
  let id: string;
  let durationMs: number;
  let windowScope: QuotaWindow["scope"];
  if (kind === "session") {
    id = "5h";
    durationMs = 5 * HOUR_MS;
  } else if (kind === "weekly_all") {
    id = "7d";
    durationMs = 7 * DAY_MS;
  } else if (kind === "weekly_scoped") {
    if (model?.["id"] === "all-models") return undefined;
    const fromId = modelSlug(model?.["id"]);
    const name =
      (fromId !== undefined && MODEL_FAMILIES.includes(fromId)
        ? fromId
        : undefined) ??
      modelSlug(model?.["display_name"]) ??
      fromId;
    if (!name) return undefined;
    id = `7d:${name}`;
    durationMs = 7 * DAY_MS;
    windowScope = { models: [name] };
  } else {
    return undefined;
  }
  return percentWindow(
    id,
    durationMs,
    observedAt,
    value["percent_precise"],
    value["percent"],
    parseTimestamp(value["resets_at"]),
    windowScope,
    severityStatus(value["severity"]),
  );
}

function minorAmount(amount: unknown, exponent: unknown): number | undefined {
  const value = finiteNumber(amount);
  if (value === undefined) return undefined;
  const exp = finiteNumber(exponent) ?? 2;
  return value / 10 ** Math.max(0, Math.min(6, Math.trunc(exp)));
}

function extraUsageBalance(
  payload: Record<string, unknown>,
): QuotaBalance | undefined {
  const extra = isRecord(payload["extra_usage"])
    ? payload["extra_usage"]
    : undefined;
  const spend = isRecord(payload["spend"]) ? payload["spend"] : undefined;
  if (!extra && !spend) return undefined;
  const spendUsed =
    spend && isRecord(spend["used"]) ? spend["used"] : undefined;
  const spendLimit =
    spend && isRecord(spend["limit"]) ? spend["limit"] : undefined;
  const currency =
    nonEmptyString(spendUsed?.["currency"]) ??
    nonEmptyString(extra?.["currency"]);
  const isUsd = currency === undefined || currency.toUpperCase() === "USD";
  const decimals = extra?.["decimal_places"];
  const used = spendUsed
    ? minorAmount(spendUsed["amount_minor"], spendUsed["exponent"])
    : minorAmount(extra?.["used_credits"], decimals);
  const limit = spendLimit
    ? minorAmount(spendLimit["amount_minor"], spendLimit["exponent"])
    : minorAmount(extra?.["monthly_limit"], decimals);
  const enabledValue = extra?.["is_enabled"] ?? spend?.["enabled"];
  const balance = compact<QuotaBalance>({
    id: "extra_usage",
    unit: "usd",
    used: isUsd ? used : undefined,
    limit: isUsd ? limit : undefined,
    remaining:
      isUsd && used !== undefined && limit !== undefined
        ? Math.max(0, limit - used)
        : undefined,
    enabled: typeof enabledValue === "boolean" ? enabledValue : undefined,
  });
  return Object.keys(balance).length > 2 ? balance : undefined;
}

export const parseAnthropicUsage = safely(
  (
    payload: unknown,
    observedAt: number = Date.now(),
  ): QuotaObservation | undefined => {
    if (!isRecord(payload)) return undefined;
    const windows = new Map<string, QuotaWindow>();
    for (const [key, value] of Object.entries(payload)) {
      const w = bucketWindow(key, value, observedAt);
      if (w) windows.set(w.id, w);
    }
    const limits = Array.isArray(payload["limits"])
      ? (payload["limits"] as unknown[])
      : [];
    for (const item of limits) {
      const w = limitWindow(item, observedAt);
      if (!w) continue;
      const existing = windows.get(w.id);
      if (!existing) {
        windows.set(w.id, w);
        continue;
      }
      const preferLimit = (w.precision ?? 1) < (existing.precision ?? 1);
      const [chosen, other] = preferLimit ? [w, existing] : [existing, w];
      const status = worseStatus(chosen.status, other.status);
      windows.set(w.id, compact<QuotaWindow>({ ...chosen, status }));
    }
    const balance = extraUsageBalance(payload);
    return buildObservation("endpoint", observedAt, [...windows.values()], {
      balances: balance ? [balance] : [],
      raw: payload,
    });
  },
);

export async function fetchAnthropicUsage(
  token: string,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<QuotaObservation | undefined> {
  const payload = await getJson(
    ANTHROPIC_USAGE_URL,
    {
      authorization: `Bearer ${token}`,
      "anthropic-beta": ANTHROPIC_OAUTH_BETA,
      accept: "application/json",
    },
    signal,
  );
  return parseAnthropicUsage(payload, now());
}
