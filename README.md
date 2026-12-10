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

### Layout

- `src/core`: types, tracker, merging
- `src/adapters`: one module per provider adapter
- `src/integrations/with-quota`: the pi-ai `Models` binding
- `src/integrations/coding-agent`: the pi coding agent extension

Tests sit next to the code as `*.test.ts`.
