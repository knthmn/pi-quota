import type {
  Api,
  AssistantMessage,
  AuthResult,
  Model,
} from "@earendil-works/pi-ai";

export type QuotaSource = "endpoint" | "headers" | "stream" | "message";

export type QuotaAuthType = "oauth" | "api_key";

export interface QuotaWindow {
  id: string;
  observedAt: number;
  source: QuotaSource;
  kind: "rolling" | "fixed" | "token-bucket" | "calendar";
  durationMs?: number;
  scope?: { models?: string[]; feature?: string };
  used?: number;
  precision?: number;
  amount?: QuotaAmount;
  resetsAt?: number;
  status?: "ok" | "warning" | "exhausted";
  enforced?: boolean;
}

export interface QuotaAmount {
  unit: "tokens" | "requests" | "usd" | "credits";
  limit?: number;
  remaining?: number;
  used?: number;
}

export interface QuotaBalance {
  id: string;
  unit: "usd" | "credits";
  remaining?: number;
  used?: number;
  limit?: number;
  unlimited?: boolean;
  enabled?: boolean;
}

export interface QuotaSnapshot {
  account: string;
  provider: string;
  plan?: string;
  observedAt: number;
  source: QuotaSource;
  windows: QuotaWindow[];
  balances?: QuotaBalance[];
  raw?: unknown;
}

export type QuotaObservation = Omit<QuotaSnapshot, "account" | "provider">;

export interface QuotaMatchInput {
  provider: string;
  model?: Model<Api>;
  authType?: QuotaAuthType;
}

export interface QuotaTarget extends QuotaMatchInput {
  account: string;
  auth?: () => Promise<AuthResult | undefined>;
}

export interface QuotaAdapter {
  id: string;
  minFetchIntervalMs?: number;
  matches(t: QuotaMatchInput): boolean;
  fromHeaders?(
    res: { status: number; headers: Record<string, string> },
    model: Model<Api>,
  ): QuotaObservation | undefined;
  fromStreamEvent?(
    data: unknown,
    model: Model<Api>,
  ): QuotaObservation | undefined;
  fromMessage?(msg: AssistantMessage): QuotaObservation | undefined;
  fetch?(
    t: QuotaTarget,
    signal: AbortSignal,
  ): Promise<QuotaObservation | undefined>;
}

export interface QuotaCacheEntry {
  snapshot?: QuotaSnapshot;
  lastFetchAt?: number;
  blockedUntil?: number;
  backoffMs?: number;
}

export interface QuotaCache {
  read(account: string): Promise<QuotaCacheEntry | undefined>;
  write(account: string, entry: QuotaCacheEntry): Promise<void>;
}

export interface QuotaGetOptions {
  maxAgeMs?: number;
  signal?: AbortSignal;
}

export interface QuotaTracker {
  get(t: QuotaTarget, o?: QuotaGetOptions): Promise<QuotaSnapshot | undefined>;
  peek(account: string): QuotaSnapshot | undefined;
  observe(t: QuotaTarget, o: QuotaObservation): void;
  subscribe(account: string, fn: (s: QuotaSnapshot) => void): () => void;
  register(adapter: QuotaAdapter): void;
  adapterFor(t: QuotaMatchInput): QuotaAdapter | undefined;
}
