import { createQuotaExtension } from "./extension.ts";

export {
  CACHE_FILE_NAME,
  createQuotaExtension,
  STATUS_KEY,
} from "./extension.ts";
export type { QuotaExtensionOptions } from "./extension.ts";
export { fileQuotaCache } from "./file-cache.ts";
export type { FileQuotaCacheOptions } from "./file-cache.ts";

const quotaExtension = createQuotaExtension();

export default quotaExtension;
