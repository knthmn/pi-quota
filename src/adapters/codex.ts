import type { QuotaAdapter } from "../core/types.ts";
import {
  CODEX_HOST,
  codexAccountId,
  fetchCodexUsage,
  parseCodexHeaders,
  parseCodexRateLimitsEvent,
} from "./parsers/codex.ts";
import { hasHost } from "./parsers/parse.ts";

export const codex: QuotaAdapter = {
  id: "codex",
  minFetchIntervalMs: 60_000,
  matches: ({ model, authType }) =>
    authType !== "api_key" &&
    model?.api === "openai-codex-responses" &&
    hasHost(model, CODEX_HOST),
  fromHeaders: (res) => parseCodexHeaders(res.headers),
  fromStreamEvent: (data) => parseCodexRateLimitsEvent(data),
  async fetch(t, signal) {
    const key = (await t.auth?.())?.auth.apiKey;
    if (typeof key !== "string" || codexAccountId(key) === undefined) {
      return undefined;
    }
    return fetchCodexUsage(key, signal);
  },
};
