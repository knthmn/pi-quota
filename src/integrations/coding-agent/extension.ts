import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { mergeSnapshot } from "../../core/merge.ts";
import { createQuotaTracker } from "../../core/tracker.ts";
import type {
  QuotaAdapter,
  QuotaCache,
  QuotaCacheEntry,
  QuotaMatchInput,
  QuotaObservation,
  QuotaTarget,
  QuotaTracker,
} from "../../core/types.ts";
import { fileQuotaCache } from "./file-cache.ts";
import { formatBlock, formatClock, formatStatus } from "./format.ts";

export const STATUS_KEY = "quota";
export const CACHE_FILE_NAME = "pi-quota-cache.json";

export interface QuotaExtensionOptions {
  cache?: QuotaCache;
  cachePath?: string;
  adapters?: QuotaAdapter[];
  now?: () => number;
}

type ModelRegistry = ExtensionContext["modelRegistry"];

function authType(
  registry: ModelRegistry,
  model: Model<Api>,
): "oauth" | "api_key" {
  try {
    return registry.isUsingOAuth(model) ? "oauth" : "api_key";
  } catch {
    return "api_key";
  }
}

function matchInput(
  registry: ModelRegistry,
  model: Model<Api>,
): QuotaMatchInput {
  return {
    provider: model.provider,
    model,
    authType: authType(registry, model),
  };
}

function target(registry: ModelRegistry, model: Model<Api>): QuotaTarget {
  return {
    account: model.provider,
    ...matchInput(registry, model),
    auth: () => registry.getProviderAuth(model.provider),
  };
}

function currentModel(ctx: ExtensionContext): Model<Api> | undefined {
  return ctx.model as Model<Api> | undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseArgs(args: string): { refresh: boolean } {
  const words = args.trim().split(/\s+/).filter(Boolean);
  return { refresh: words.includes("--refresh") || words.includes("-r") };
}

async function defaultAgentDir(): Promise<string> {
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  return getAgentDir();
}

export function createQuotaExtension(
  options: QuotaExtensionOptions = {},
): (pi: ExtensionAPI) => Promise<void> {
  return async (pi) => {
    const now = options.now ?? Date.now;
    const store =
      options.cache ??
      fileQuotaCache(
        options.cachePath ?? join(await defaultAgentDir(), CACHE_FILE_NAME),
      );
    const pending = new Set<Promise<void>>();
    const cache: QuotaCache = {
      read: (account) => store.read(account),
      write(account, entry) {
        const write = store.write(account, entry);
        pending.add(write);
        void write.catch(() => undefined).finally(() => pending.delete(write));
        return write;
      },
    };

    async function writesSettled(): Promise<void> {
      for (let round = 0; round < 3 && pending.size > 0; round++) {
        await Promise.allSettled(pending);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    const tracker: QuotaTracker = createQuotaTracker({
      cache,
      ...(options.adapters ? { adapters: options.adapters } : {}),
      now,
    });

    function adapterFor(
      registry: ModelRegistry,
      model: Model<Api>,
    ): QuotaAdapter | undefined {
      return tracker.adapterFor(matchInput(registry, model));
    }

    function render(ctx: ExtensionContext): void {
      try {
        if (!ctx.hasUI) return;
        const model = currentModel(ctx);
        const text =
          model && adapterFor(ctx.modelRegistry, model)
            ? formatStatus(tracker.peek(model.provider), now())
            : undefined;
        ctx.ui.setStatus(STATUS_KEY, text);
      } catch {
        return;
      }
    }

    function record(
      ctx: ExtensionContext,
      model: Model<Api>,
      read: (adapter: QuotaAdapter) => QuotaObservation | undefined,
    ): void {
      const adapter = adapterFor(ctx.modelRegistry, model);
      if (!adapter) return;
      const observation = read(adapter);
      if (!observation) return;
      tracker.observe(target(ctx.modelRegistry, model), observation);
      render(ctx);
    }

    async function refreshCurrent(ctx: ExtensionContext): Promise<void> {
      render(ctx);
      try {
        const model = currentModel(ctx);
        if (!model || !adapterFor(ctx.modelRegistry, model)) return;
        await tracker.get(target(ctx.modelRegistry, model));
      } catch {
        return;
      }
      render(ctx);
    }

    function findModel(
      ctx: ExtensionContext,
      provider: string,
      modelId: string,
    ): Model<Api> | undefined {
      const current = currentModel(ctx);
      if (current?.provider === provider && current.id === modelId) {
        return current;
      }
      return ctx.modelRegistry.find(provider, modelId);
    }

    function guard<E>(
      fn: (event: E, ctx: ExtensionContext) => void | Promise<void>,
    ): (event: E, ctx: ExtensionContext) => Promise<void> {
      return async (event, ctx) => {
        try {
          await fn(event, ctx);
        } catch {
          return;
        }
      };
    }

    pi.on(
      "session_start",
      guard((_event, ctx) => {
        void refreshCurrent(ctx);
      }),
    );

    pi.on(
      "model_select",
      guard((_event, ctx) => {
        void refreshCurrent(ctx);
      }),
    );

    pi.on(
      "after_provider_response",
      guard((event, ctx) => {
        const model = currentModel(ctx);
        if (!model) return;
        const res = { status: event.status, headers: event.headers };
        record(ctx, model, (adapter) => adapter.fromHeaders?.(res, model));
      }),
    );

    pi.on(
      "provider_stream_event",
      guard((event, ctx) => {
        const model = findModel(ctx, event.provider, event.model);
        if (!model) return;
        record(ctx, model, (adapter) =>
          adapter.fromStreamEvent?.(event.data, model),
        );
      }),
    );

    pi.on(
      "message_end",
      guard((event, ctx) => {
        const message = event.message;
        if (message.role !== "assistant") return;
        const model = findModel(ctx, message.provider, message.model);
        if (model) {
          record(ctx, model, (adapter) => adapter.fromMessage?.(message));
        }
        render(ctx);
      }),
    );

    async function cachedEntry(provider: string): Promise<QuotaCacheEntry> {
      let stored: QuotaCacheEntry | undefined;
      try {
        stored = await store.read(provider);
      } catch {
        stored = undefined;
      }
      const entry: QuotaCacheEntry = { ...stored };
      const live = tracker.peek(provider);
      if (live) entry.snapshot = mergeSnapshot(entry.snapshot, live);
      return entry;
    }

    function providerModels(ctx: ExtensionContext): Model<Api>[] {
      const byProvider = new Map<string, Model<Api>>();
      const current = currentModel(ctx);
      if (current) byProvider.set(current.provider, current);
      for (const model of ctx.modelRegistry.getAvailable()) {
        if (!byProvider.has(model.provider)) {
          byProvider.set(model.provider, model);
        }
      }
      return [...byProvider.values()].filter((model) =>
        adapterFor(ctx.modelRegistry, model),
      );
    }

    pi.registerCommand("quota", {
      description: "Show quota for each provider (--refresh to pull)",
      getArgumentCompletions: (prefix) =>
        "--refresh".startsWith(prefix)
          ? [{ value: "--refresh", label: "--refresh" }]
          : null,
      handler: async (args, ctx) => {
        const { refresh } = parseArgs(args);
        const models = providerModels(ctx);
        if (models.length === 0) {
          ctx.ui.notify("No configured provider reports quota.", "info");
          return;
        }
        const blocks = await Promise.all(
          models.map(async (model) => {
            let error: string | undefined;
            if (refresh) {
              try {
                await tracker.get(target(ctx.modelRegistry, model), {
                  maxAgeMs: 0,
                });
              } catch (e) {
                error = errorText(e);
              }
            }
            await writesSettled();
            const { snapshot, blockedUntil } = await cachedEntry(
              model.provider,
            );
            const at = now();
            let block = formatBlock(model.provider, snapshot, at, error);
            if (refresh && blockedUntil !== undefined && blockedUntil > at) {
              block += `\n  usage endpoint rate limited until ${formatClock(blockedUntil, at)}`;
            }
            return block;
          }),
        );
        ctx.ui.notify(blocks.join("\n\n"), "info");
        render(ctx);
      },
    });
  };
}
