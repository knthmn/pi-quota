import type { QuotaAdapter } from "../core/types.ts";
import { anthropicApiKey } from "./anthropic-apikey.ts";
import { anthropicOAuth } from "./anthropic-oauth.ts";
import { codex } from "./codex.ts";
import { openaiApiKey } from "./openai-apikey.ts";

export { anthropicApiKey, anthropicOAuth, codex, openaiApiKey };
export {
  ANTHROPIC_OAUTH_BETA,
  ANTHROPIC_USAGE_URL,
  fetchAnthropicUsage,
  isAnthropicOAuthToken,
  parseAnthropicRateLimitHeaders,
  parseAnthropicUnifiedHeaders,
  parseAnthropicUsage,
} from "./parsers/anthropic.ts";
export {
  CODEX_USAGE_URL,
  codexAccountId,
  fetchCodexUsage,
  parseCodexHeaders,
  parseCodexRateLimitsEvent,
  parseCodexUsage,
} from "./parsers/codex.ts";
export {
  parseOpenAIRateLimitHeaders,
  parseOpenAIResetDuration,
} from "./parsers/openai.ts";

export const builtinQuotaAdapters: readonly QuotaAdapter[] = [
  anthropicOAuth,
  anthropicApiKey,
  codex,
  openaiApiKey,
];
