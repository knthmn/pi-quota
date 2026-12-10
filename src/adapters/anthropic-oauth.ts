import type { QuotaAdapter } from "../core/types.ts";
import {
  ANTHROPIC_HOST,
  fetchAnthropicUsage,
  isAnthropicOAuthToken,
  parseAnthropicUnifiedHeaders,
} from "./parsers/anthropic.ts";
import { hasHost } from "./parsers/parse.ts";

export const anthropicOAuth: QuotaAdapter = {
  id: "anthropic-oauth",
  minFetchIntervalMs: 180_000,
  matches: ({ model, authType }) =>
    authType === "oauth" &&
    model?.api === "anthropic-messages" &&
    hasHost(model, ANTHROPIC_HOST),
  fromHeaders: (res) => parseAnthropicUnifiedHeaders(res.headers),
  async fetch(t, signal) {
    const key = (await t.auth?.())?.auth.apiKey;
    if (!isAnthropicOAuthToken(key)) return undefined;
    return fetchAnthropicUsage(key, signal);
  },
};
