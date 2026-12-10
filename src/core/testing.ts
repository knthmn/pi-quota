import type { Api, Model } from "@earendil-works/pi-ai";

import type { QuotaObservation, QuotaWindow } from "./types.ts";

export function fakeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "fake-model",
    name: "Fake",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8192,
    ...overrides,
  };
}

export function window(
  id: string,
  observedAt: number,
  fields: Partial<QuotaWindow> = {},
): QuotaWindow {
  return { id, observedAt, source: "endpoint", kind: "rolling", ...fields };
}

export function observation(
  observedAt: number,
  windows: QuotaWindow[],
  fields: Partial<QuotaObservation> = {},
): QuotaObservation {
  return { observedAt, source: "endpoint", windows, ...fields };
}
