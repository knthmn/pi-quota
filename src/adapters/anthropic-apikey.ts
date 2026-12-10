import type { QuotaAdapter } from "../core/types.ts";
import {
  ANTHROPIC_HOST,
  parseAnthropicRateLimitHeaders,
} from "./parsers/anthropic.ts";
import { hasHost } from "./parsers/parse.ts";

export const anthropicApiKey: QuotaAdapter = {
  id: "anthropic-apikey",
  matches: ({ model, authType }) =>
    authType === "api_key" &&
    model?.api === "anthropic-messages" &&
    hasHost(model, ANTHROPIC_HOST),
  fromHeaders: (res) => parseAnthropicRateLimitHeaders(res.headers),
};
