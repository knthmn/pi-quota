import type { QuotaSnapshot, QuotaWindow } from "../../core/types.ts";

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function formatPercent(used: number): string {
  return `${String(Math.round(used * 100))}%`;
}

export function formatClock(at: number, now: number): string {
  const date = new Date(at);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (
    at - now < 24 * 60 * 60_000 &&
    new Date(now).getDate() === date.getDate()
  ) {
    return time;
  }
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${String(seconds)}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${String(hours)}h ago`;
  return `${String(Math.round(hours / 24))}d ago`;
}

function windowValue(w: QuotaWindow): string | undefined {
  const parts: string[] = [];
  if (w.used !== undefined) parts.push(formatPercent(w.used));
  if (w.status === "warning" || w.status === "exhausted") parts.push(w.status);
  if (parts.length === 0) return undefined;
  return `${w.id} ${parts.join(" ")}`;
}

function nextReset(
  windows: readonly QuotaWindow[],
  now: number,
): number | undefined {
  const exhausted = windows.filter(
    (w) => w.status === "exhausted" && w.resetsAt !== undefined,
  );
  const candidates = exhausted.length > 0 ? exhausted : windows;
  let best: number | undefined;
  for (const w of candidates) {
    if (w.resetsAt === undefined || w.resetsAt <= now) continue;
    if (best === undefined || w.resetsAt < best) best = w.resetsAt;
  }
  return best;
}

export function formatStatus(
  snapshot: QuotaSnapshot | undefined,
  now: number,
): string | undefined {
  if (!snapshot) return undefined;
  const shown = snapshot.windows.filter(
    (w) => w.enforced !== false && windowValue(w) !== undefined,
  );
  if (shown.length === 0) return undefined;
  const text = shown.map((w) => windowValue(w)).join(" · ");
  const reset = nextReset(shown, now);
  return reset === undefined
    ? text
    : `${text} (resets ${formatClock(reset, now)})`;
}

function windowLine(w: QuotaWindow, now: number): string {
  const parts = [w.id];
  if (w.used !== undefined) parts.push(formatPercent(w.used));
  if (w.amount?.remaining !== undefined && w.amount.limit !== undefined) {
    parts.push(
      `${String(w.amount.remaining)}/${String(w.amount.limit)} ${w.amount.unit} left`,
    );
  }
  if (w.status && w.status !== "ok") parts.push(w.status);
  if (w.resetsAt !== undefined) {
    parts.push(`resets ${formatClock(w.resetsAt, now)}`);
  }
  parts.push(`(${w.source}, ${formatAge(now - w.observedAt)})`);
  return `  ${parts.join("  ")}`;
}

export function formatBlock(
  provider: string,
  snapshot: QuotaSnapshot | undefined,
  now: number,
  error?: string,
): string {
  const title = snapshot?.plan ? `${provider} (${snapshot.plan})` : provider;
  const lines = [title];
  if (snapshot && snapshot.windows.length > 0) {
    for (const w of snapshot.windows) lines.push(windowLine(w, now));
  } else {
    lines.push("  no data yet");
  }
  for (const b of snapshot?.balances ?? []) {
    const value = b.unlimited
      ? "unlimited"
      : b.remaining !== undefined
        ? `${String(b.remaining)} ${b.unit} left`
        : b.used !== undefined
          ? `${String(b.used)} ${b.unit} used`
          : undefined;
    if (value) lines.push(`  ${b.id}  ${value}`);
  }
  if (error) lines.push(`  refresh failed: ${error}`);
  return lines.join("\n");
}
