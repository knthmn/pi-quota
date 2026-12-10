import type { QuotaAdapter } from "../core/types.ts";
import { OPENAI_HOST, parseOpenAIRateLimitHeaders } from "./parsers/openai.ts";
import { hasHost } from "./parsers/parse.ts";

export const openaiApiKey: QuotaAdapter = {
  id: "openai-apikey",
  matches: ({ model, authType }) =>
    authType === "api_key" && hasHost(model, OPENAI_HOST),
  fromHeaders: (res) => parseOpenAIRateLimitHeaders(res.headers),
};
