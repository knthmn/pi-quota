export type QuotaSource = "endpoint" | "headers" | "stream" | "message";

export const quotaSources: readonly QuotaSource[] = [
  "endpoint",
  "headers",
  "stream",
  "message",
];
