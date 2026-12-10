import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  AuthType,
  Model,
  Models,
  MutableModels,
  ProviderResponse,
} from "@earendil-works/pi-ai";

import type {
  QuotaAdapter,
  QuotaObservation,
  QuotaTarget,
  QuotaTracker,
} from "../../core/types.ts";

export interface WithQuotaOptions {
  account?: (model: Model<Api>) => string | undefined;
}

interface QuotaHooks {
  onResponse?: (
    response: ProviderResponse,
    model: Model<Api>,
  ) => void | Promise<void>;
  onProviderStreamEvent?: (
    data: unknown,
    model: Model<Api>,
  ) => void | Promise<void>;
}

function isMutableModels(models: Models): models is MutableModels {
  return (
    "setProvider" in models &&
    "deleteProvider" in models &&
    "clearProviders" in models
  );
}

export function withQuota(
  models: MutableModels,
  tracker: QuotaTracker,
  options?: WithQuotaOptions,
): MutableModels;
export function withQuota(
  models: Models,
  tracker: QuotaTracker,
  options?: WithQuotaOptions,
): Models;
export function withQuota(
  models: Models,
  tracker: QuotaTracker,
  options?: WithQuotaOptions,
): Models {
  const accountOf = options?.account ?? ((model: Model<Api>) => model.provider);
  const authTypes = new Map<string, Promise<AuthType | undefined>>();

  function authType(provider: string): Promise<AuthType | undefined> {
    const cached = authTypes.get(provider);
    if (cached) return cached;
    const resolved = Promise.resolve()
      .then(() => models.checkAuth(provider))
      .then(
        (check) => check?.type,
        () => {
          if (authTypes.get(provider) === resolved) forget(provider);
          return undefined;
        },
      );
    authTypes.set(provider, resolved);
    return resolved;
  }

  function forget(provider: string): void {
    authTypes.delete(provider);
  }

  function safeAccount(model: Model<Api>): string | undefined {
    try {
      return accountOf(model);
    } catch {
      return undefined;
    }
  }

  function record(
    account: string,
    model: Model<Api>,
    type: AuthType | undefined,
    read: (adapter: QuotaAdapter) => QuotaObservation | undefined,
  ): void {
    try {
      const target: QuotaTarget = { account, provider: model.provider, model };
      if (type) target.authType = type;
      const adapter = tracker.adapterFor(target);
      if (!adapter) return;
      const observation = read(adapter);
      if (observation) tracker.observe(target, observation);
    } catch {
      return;
    }
  }

  function bind(
    account: string,
    model: Model<Api>,
  ): {
    hooks: (caller: QuotaHooks | undefined) => QuotaHooks;
    message: (message: AssistantMessage) => void;
  } {
    const type = authType(model.provider);
    const later = (
      read: (adapter: QuotaAdapter) => QuotaObservation | undefined,
    ): void => {
      void type.then((t) => {
        record(account, model, t, read);
      });
    };
    return {
      hooks: (caller) => ({
        onResponse: async (response, hookModel) => {
          try {
            await caller?.onResponse?.(response, hookModel);
          } finally {
            later((adapter) => adapter.fromHeaders?.(response, model));
          }
        },
        onProviderStreamEvent: async (data, hookModel) => {
          try {
            await caller?.onProviderStreamEvent?.(data, hookModel);
          } finally {
            later((adapter) => adapter.fromStreamEvent?.(data, model));
          }
        },
      }),
      message: (message) => {
        later((adapter) => adapter.fromMessage?.(message));
      },
    };
  }

  function withHooks<O extends QuotaHooks>(
    model: Model<Api>,
    callerOptions: O | undefined,
  ): { options: O | undefined; message?: (message: AssistantMessage) => void } {
    const account = safeAccount(model);
    if (account === undefined) return { options: callerOptions };
    const bound = bind(account, model);
    return {
      options: { ...callerOptions, ...bound.hooks(callerOptions) } as O,
      message: bound.message,
    };
  }

  function watchStream(
    stream: AssistantMessageEventStream,
    message: ((m: AssistantMessage) => void) | undefined,
  ): AssistantMessageEventStream {
    if (message) {
      stream.result().then(message, () => undefined);
    }
    return stream;
  }

  function watchMessage(
    result: Promise<AssistantMessage>,
    message: ((m: AssistantMessage) => void) | undefined,
  ): Promise<AssistantMessage> {
    if (message) {
      result.then(message, () => undefined);
    }
    return result;
  }

  const wrapped: Models = {
    getProviders: () => models.getProviders(),
    getProvider: (id) => models.getProvider(id),
    getModels: (provider) => models.getModels(provider),
    getModel: (provider, id) => models.getModel(provider, id),
    getModelsOfType: (type, provider) => models.getModelsOfType(type, provider),
    getModelOfType: (type, provider, id) =>
      models.getModelOfType(type, provider, id),
    getAllModels: (provider) => models.getAllModels(provider),
    refresh: (o) => models.refresh(o),
    checkAuth: (providerId, o) => models.checkAuth(providerId, o),
    getAvailable: (providerId, o) => models.getAvailable(providerId, o),
    getAvailableOfType: (type, providerId, o) =>
      models.getAvailableOfType(type, providerId, o),
    getAllAvailable: (providerId, o) => models.getAllAvailable(providerId, o),
    getAuth: models.getAuth.bind(models),
    login: async (providerId, type, interaction, o) => {
      try {
        return await models.login(providerId, type, interaction, o);
      } finally {
        forget(providerId);
      }
    },
    logout: async (providerId, o) => {
      try {
        await models.logout(providerId, o);
      } finally {
        forget(providerId);
      }
    },
    stream: (model, context, o) => {
      const { options: next, message } = withHooks(model, o);
      return watchStream(models.stream(model, context, next), message);
    },
    complete: (model, context, o) => {
      const { options: next, message } = withHooks(model, o);
      return watchMessage(models.complete(model, context, next), message);
    },
    streamSimple: (model, context, o) => {
      const { options: next, message } = withHooks(model, o);
      return watchStream(models.streamSimple(model, context, next), message);
    },
    completeSimple: (model, context, o) => {
      const { options: next, message } = withHooks(model, o);
      return watchMessage(models.completeSimple(model, context, next), message);
    },
    streamDeferred: (model, handle, o) => {
      const { options: next, message } = withHooks(model, o);
      return watchStream(models.streamDeferred(model, handle, next), message);
    },
    fetchDeferred: (model, handle, o) => {
      const { options: next, message } = withHooks(model, o);
      return watchMessage(models.fetchDeferred(model, handle, next), message);
    },
    cancelDeferred: (model, handle, o) =>
      models.cancelDeferred(model, handle, o),
    generateImages: (model, context, o) =>
      models.generateImages(model, context, o),
    classify: (model, context, o) => models.classify(model, context, o),
  };
  if (!isMutableModels(models)) return wrapped;
  const mutable: MutableModels = {
    ...wrapped,
    setProvider: (provider) => {
      models.setProvider(provider);
      forget(provider.id);
    },
    deleteProvider: (id) => {
      models.deleteProvider(id);
      forget(id);
    },
    clearProviders: () => {
      models.clearProviders();
      authTypes.clear();
    },
  };
  return mutable;
}
