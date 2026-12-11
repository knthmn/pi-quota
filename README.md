# pi-quota

Subscription and rate-limit quota for [pi-ai](https://github.com/earendil-works/pi) providers. One normalized snapshot per account, read from normal requests and pulled from usage endpoints when stale.

## Entry points

| Import                  | Content                                     |
| ----------------------- | ------------------------------------------- |
| `pi-quota`              | Types, `createQuotaTracker`, merging        |
| `pi-quota/adapters`     | Built-in provider adapters                  |
| `pi-quota/with-quota`   | `withQuota`, the binding for pi-ai `Models` |
| `pi-quota/coding-agent` | Extension for the pi coding agent           |

`@earendil-works/pi-ai` `^1.8.0` is a peer dependency. The package is ESM only.

## Install

The package is not on npm. Each release is a GitHub release with the packed package attached, `dist` included. Depend on its tarball URL:

```sh
pnpm add https://github.com/knthmn/pi-quota/releases/download/v0.1.1/pi-quota-0.1.1.tgz
```

The tarball runs no script on install, so it also works with `--ignore-scripts`. To upgrade, change both version numbers in the URL. The [releases page](https://github.com/knthmn/pi-quota/releases) lists the versions.

Installing from a git tag also works, as long as the install runs scripts: pnpm builds `dist` with the package's `prepack` script. It does not work with `--ignore-scripts`.

```sh
pnpm add github:knthmn/pi-quota#v0.1.1
```

pnpm builds a git dependency only when the app approves it in `pnpm-workspace.yaml`. The entry has no commit hash, so it covers every tag:

```yaml
allowBuilds:
  "pi-quota@git+https://github.com/knthmn/pi-quota.git": true
```

## Built-in adapters

`pi-quota/adapters` exports one adapter per pi-ai built-in provider. The tracker uses them after the adapters the application passes. An adapter matches on the model's `api`, the host of its `baseUrl` and the auth type, never on the provider id, so renamed providers (such as connection ids) keep working.

| Adapter           | Matches                                                          | Headers                         | Stream event        | Pull                                           |
| ----------------- | ---------------------------------------------------------------- | ------------------------------- | ------------------- | ---------------------------------------------- |
| `anthropicOAuth`  | api `anthropic-messages`, host `api.anthropic.com`, OAuth        | `anthropic-ratelimit-unified-*` |                     | `/api/oauth/usage`, every 3 min at most        |
| `anthropicApiKey` | api `anthropic-messages`, host `api.anthropic.com`, API key      | `anthropic-ratelimit-*`         |                     |                                                |
| `codex`           | api `openai-codex-responses`, host `chatgpt.com`, not an API key | `x-codex-*`                     | `codex.rate_limits` | `/backend-api/wham/usage`, every 1 min at most |
| `openaiApiKey`    | host `api.openai.com`, API key                                   | `x-ratelimit-*`                 |                     |                                                |

Window ids:

- Subscriptions: `5h`, `7d`, and model-scoped weeks such as `7d:opus` or `7d:fable` (Anthropic, from the model family or a slug of its name). Anthropic also reports `overage` from headers. It has `enforced: false` and no status when extra usage is turned off, and `exhausted` only when extra usage is on and spent. Codex names a window by its length (`5h` and `7d` when the length is missing), and prefixes extra metered limits with their name, such as `codex_spark:5h`.
- API keys: per-minute buckets `rpm`, `tpm`, `itpm` and `otpm`, with counts in `amount`.

Balances: `extra_usage` (Anthropic, USD) and `credits` (Codex).

All formats except the API-key headers are undocumented. Parsers return `undefined` for anything they cannot read instead of throwing, including a usage endpoint body that is not JSON, and each observation keeps the provider payload, or the matching headers, in `raw`. A pull that answers 429 throws `QuotaRateLimitError`. Every reading sets `precision` from the digits the source sent (0.01 for a whole percent, 0.001 for one decimal), so a merged window does not keep a stale rounding. Pulls set `status` to `ok` only when nothing suggests a warning: Anthropic's `severity`, or usage below 90% (5h) or 25% (weekly) when it has none. Codex marks the fullest window of a limit the server reports as reached `exhausted`.

### Parsers for custom adapters

The parsers are exported so an application can build adapters for its own providers, for example a Claude Code provider that has an Anthropic OAuth token:

| Export                                          | Reads                                        |
| ----------------------------------------------- | -------------------------------------------- |
| `parseAnthropicUsage(payload, now?)`            | `/api/oauth/usage` body                      |
| `fetchAnthropicUsage(token, signal)`            | Pulls and parses `/api/oauth/usage`          |
| `isAnthropicOAuthToken(key)`                    | Whether a key is an Anthropic OAuth token    |
| `parseAnthropicUnifiedHeaders(headers, now?)`   | `anthropic-ratelimit-unified-*`              |
| `parseAnthropicRateLimitHeaders(headers, now?)` | `anthropic-ratelimit-*`                      |
| `parseCodexHeaders(headers, now?)`              | `x-codex-*`                                  |
| `parseCodexRateLimitsEvent(data, now?)`         | `codex.rate_limits` event                    |
| `parseCodexUsage(payload, now?)`                | `wham/usage` body                            |
| `fetchCodexUsage(token, signal)`                | Pulls and parses `wham/usage`                |
| `codexAccountId(token)`                         | ChatGPT account id from a Codex access token |
| `parseOpenAIRateLimitHeaders(headers, now?)`    | `x-ratelimit-*`                              |

```typescript
import type { QuotaAdapter } from "pi-quota";
import { fetchAnthropicUsage, isAnthropicOAuthToken } from "pi-quota/adapters";

const claudeCode: QuotaAdapter = {
  id: "claude-code",
  minFetchIntervalMs: 180_000,
  matches: ({ model }) => model?.api === "claude-code-stream-json",
  async fetch(t, signal) {
    const key = (await t.auth?.())?.auth.apiKey;
    return isAnthropicOAuthToken(key)
      ? fetchAnthropicUsage(key, signal)
      : undefined;
  },
};
```

## pi coding agent extension

The package is also a pi package. Install it with `pi install`, from npm once it is published or from a checkout:

```sh
pi install git:github.com/knthmn/pi-quota
pi install ./pi-quota
```

It shows quota for providers that have an adapter and shows nothing for the others, such as pi-claude-code.

- **Footer status** for the current model's provider, such as `5h 23% · 7d 39% (resets 14:00)`. A window at `warning` or `exhausted` shows that word. Windows that are not enforced, such as disabled Anthropic extra usage, are left out of the footer. It updates after each response, on session start and on `/model`.
- **`/quota`** lists each configured provider that has an adapter: every window with percent used, reset time, source and age. `/quota --refresh` pulls each provider's usage endpoint, within the adapter's minimum fetch interval and any rate-limit block.
- Nothing enters the model context.

Quota comes from response headers (`after_provider_response`), provider stream events (`provider_stream_event`) and assistant messages (`message_end`). Pulls use the provider's own credentials (`ctx.modelRegistry.getProviderAuth`). The account key is the provider id.

The state is kept in `pi-quota-cache.json` in pi's agent directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`). Parallel pi processes share it: each write takes a lock file next to it, merges its entry with the stored one and replaces the file atomically, and each process re-reads the file before a pull, so the last pull time and rate-limit blocks hold across processes. A missing or damaged file reads as empty.

To embed the extension with other options, `pi-quota/coding-agent` exports `createQuotaExtension({ cache, cachePath, adapters })` and `fileQuotaCache(path)`.

## Development

### Prerequisites

- [Vite+](https://viteplus.dev/guide/) (`vp`), which manages the Node.js version in `.node-version` and the pnpm version in `package.json`
- [Bearer](https://docs.bearer.com/guides/installation/) (optional, for local security scanning)

### Commands

```sh
vp install   # install dependencies
vp check     # format, lint and type-check
vp test      # unit tests, with a JUnit report in test-results/
vp pack      # build dist/ with ESM and type declarations
```

Run `vp check --fix` to apply formatting.

### CI

GitHub Actions runs on every pull request and on demand: `bearer-sast`, `code-quality` (`vp check`), `test` (`vp test`) and `build` (`vp pack`).

### Usage with pi-ai `Models`

```ts
import { createQuotaTracker, memoryQuotaCache } from "pi-quota";
import { withQuota } from "pi-quota/with-quota";

const quota = createQuotaTracker({ cache: memoryQuotaCache() });
const agentModels = withTiers(withQuota(models, quota), tierOptions);
const snapshot = await quota.get({
  account: "claude-code",
  provider: "claude-code",
  auth: () => models.getAuth("claude-code"),
});
```

`withQuota` reads response headers, provider stream events and final messages of every chat request into the tracker. The account defaults to the model's provider id; pass `account` to map models differently, or return `undefined` to skip a request. Place it under any wrapper that rewrites the provider, such as a tier wrapper. Quota parsing never fails a request.

### Release

1. Merge a PR that sets `version` in `package.json` to the next semver version.
2. Tag that commit on `main` and push the tag: `git tag v0.1.2 && git push origin v0.1.2`.

The `Release` workflow then checks that the tag matches the `package.json` version and is on `main`, runs `vp check` and `vp test`, packs the package and creates the GitHub release with `pi-quota-<version>.tgz`. Only the final release step gets write access to the repository. A version with a pre-release suffix, such as `0.2.0-rc.1`, is published as a pre-release. A tag that does not match fails the workflow and publishes nothing.

### Layout

- `src/core`: types, tracker, merging
- `src/adapters`: one module per provider adapter
- `src/integrations/with-quota`: the pi-ai `Models` binding
- `src/integrations/coding-agent`: the pi coding agent extension

Tests sit next to the code as `*.test.ts`. Adapter fixtures are in `src/adapters/fixtures`, with their sources in its README.

## License

MIT, see [LICENSE](LICENSE).
