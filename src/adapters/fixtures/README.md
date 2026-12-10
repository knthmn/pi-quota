# Adapter fixtures

No fixture is a live capture. Each copies a payload or header set from the public source named below. Collected on 2026-12-09.

- anthropic/oauth-usage.json: lucacadalora/oyenza-studio `crates/studio-usage/src/fixtures/claude/usage.json`, plus `utilization_precise`, `percent_precise`, `severity`, `credits_ever_enabled` whose presence and types come from AThevon/TokenEater `Tools/contract-check/baselines/claude-usage.json` (a live-shape baseline). Field reads match pi-usage-meters `extensions/core.js` (fetchAnthropic).
- anthropic/oauth-usage-minimal.json: CodeZeno/Claude-Code-Usage-Monitor `src/poller/fixtures/claude.json`, with `five_hour: null` (Ultra case, pi-usage-meters tests).
- anthropic/unified-headers-*.json: header names and value formats from Claude Code source `services/claudeAiLimits.ts` and `mockRateLimits.ts` (chauncygu/collection-claude-code-source-code), and DevDock-AI/claude-unlimited `observation.py` (utilization 0..1, reset Unix seconds). Values from experientiallabs/experiential `rate_limit_headers.rs` tests.
- anthropic/apikey-headers.json: DataDog/dd-apm-test-agent VCR cassette `anthropic_v1_messages_post_717ba0b4.yaml`; requests-* from Anthropic docs.
- codex/headers-sse.json: names from openai/codex `codex-rs/codex-api/src/rate_limits.rs` (parse_rate_limit_for_limit, credits, extra limit families), sub2api passthrough list (`reset-after-seconds`, `over-secondary-limit-percent`), values from experiential tests and codex tests.
- codex/rate-limits-event.json: openai/codex `codex-rs/core/tests/suite/client_websockets.rs` (responses_websocket_emits_rate_limit_events). Parser: `parse_rate_limit_event` in rate_limits.rs (also reads `metered_limit_name` / `limit_name`).
- codex/wham-usage*.json: lucacadalora/oyenza-studio `fixtures/codex/usage.json` and CodeZeno `fixtures/codex.json`. Schema: openai/codex `codex-backend-openapi-models` RateLimitStatusPayload (used_percent integer, limit_window_seconds, reset_at Unix s). Request: pi-usage-meters fetchCodex (`ChatGPT-Account-Id` from the JWT claim `https://api.openai.com/auth`.chatgpt_account_id).
- openai/apikey-headers.json: DataDog cassette `openai_chat_completions_post_917478d0.yaml` (reset durations like `17ms`, `6m0s`).

pi-ai 1.8.0 facts: codex baseUrl `https://chatgpt.com/backend-api`, anthropic `https://api.anthropic.com`, openai `https://api.openai.com/v1`; OAuth detection `apiKey.includes("sk-ant-oat")`; OAuth `toAuth` returns `{ apiKey: access }`; `onProviderStreamEvent` gets every parsed Codex event (SSE and WebSocket).
