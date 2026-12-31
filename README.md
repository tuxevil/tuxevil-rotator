<div align="center">

[![npm version](https://img.shields.io/npm/v/tuxevil-rotator?logo=npm&label=version)](https://www.npmjs.com/package/tuxevil-rotator)
[![Node](https://img.shields.io/badge/node-22.23.4%2B%20%7C%2024.22.1%2B%20%7C%2026.12.1%2B-brightgreen?logo=node.js)](package.json)
[![License](https://img.shields.io/github/license/tuxevil/tuxevil-rotator?logo=opensourceinitiative)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/tuxevil/tuxevil-rotator/ci.yml?logo=github&label=CI)](https://github.com/tuxevil/tuxevil-rotator/actions)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Docker Image](https://img.shields.io/badge/ghcr.io-tuxevil--rotator-blue?logo=docker)](https://github.com/tuxevil/tuxevil-rotator/pkgs/container/tuxevil-rotator)
[![Stars](https://img.shields.io/github/stars/tuxevil/tuxevil-rotator?style=social)](https://github.com/tuxevil/tuxevil-rotator/stargazers)

[![Installations](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftelemetry.tuxevil.com%2Fv1%2Fpublic-stats&query=%24.installsFormatted&label=installations&color=6366f1)](https://telemetry.tuxevil.com/v1/public-stats)
[![Requests Routed](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftelemetry.tuxevil.com%2Fv1%2Fpublic-stats&query=%24.requestsFormatted&label=requests%20routed&color=10b981)](https://telemetry.tuxevil.com/v1/public-stats)
[![Input Tokens](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftelemetry.tuxevil.com%2Fv1%2Fpublic-stats&query=%24.tokensInputFormatted&label=input%20tokens&color=3b82f6)](https://telemetry.tuxevil.com/v1/public-stats)
[![Output Tokens](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftelemetry.tuxevil.com%2Fv1%2Fpublic-stats&query=%24.tokensOutputFormatted&label=output%20tokens&color=8b5cf6)](https://telemetry.tuxevil.com/v1/public-stats)
[![Estimated Savings](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftelemetry.tuxevil.com%2Fv1%2Fpublic-stats&query=%24.savingsFormatted&label=estimated%20savings&color=f59e0b)](https://telemetry.tuxevil.com/v1/public-stats)

[View live telemetry stats](https://telemetry.tuxevil.com/stats)

![tuxevil-rotator logo](./tuxevil-rotator_logo.png)

</div>

# tuxevil-rotator

**Production-ready OpenAI-compatible gateway for multiple free-tier LLM providers.**

> **Not a developer? No manual steps needed.** Ask your AI agent (OpenCode, Codex, Claude Code, Cursor, Cline…) to: *"Install tuxevil-rotator following docs/agent-install-prompt.md"* — that file contains a ready-made copy-paste prompt (English and Spanish) that walks your agent through the whole installation, account logins, background service, and wiring your agent to it.

> **Container migration notice:** `ghcr.io/tuxevil/pi-antigravity-rotator` is deprecated. Use [`ghcr.io/tuxevil/tuxevil-rotator:latest`](https://github.com/tuxevil/tuxevil-rotator/pkgs/container/tuxevil-rotator) for new deployments. The legacy image remains available as a frozen compatibility reference; see the [migration guide](docs/migrating-from-pi-antigravity-rotator.md).

Multi-account load balancing, per-model quota routing, account health scoring, access control with Virtual Keys, and cost auditing — via a single local endpoint that any agent can use. Even with a single account.

Originally built as a multi-account rotator for Google Antigravity. It now generalizes that rotation layer across providers with per-account credentials: Google Antigravity, Antigravity AGY (`language_server`), Ollama Cloud, OpenAI Codex, and OpenCode Zen, designed so new providers slot in without modifying core engine logic.

> **⚠️ WARNING:** Using this proxy may put connected accounts at risk of Terms of Service enforcement, including restriction, suspension, or permanent bans. Use at your own risk.

<details>
<summary><strong>⚠️ Terms of Service Warning — Read Before Installing</strong></summary>

> [!CAUTION]
> This is an unofficial tool. Routing traffic through this proxy may violate a provider's Terms of Service or trigger automated abuse or policy enforcement systems.
>
> **By using this proxy, you acknowledge:**
> - Your account may be restricted, suspended, shadow-banned, or permanently banned
> - Multi-account rotation and proxying can increase account risk compared to normal interactive usage
> - You assume all responsibility for the accounts and traffic routed through this tool
>
> **Recommendation:** Do not use your primary account on any provider. Prefer disposable or lower-risk accounts, and keep account exposure conservative.

</details>

> **Migrating from `pi-antigravity-rotator`?** Install the new `tuxevil-rotator` package. It includes the new CLI plus a legacy shim, automatically migrates legacy config files, and keeps old environment variables and paths working as fallbacks. See [Migration from pi-antigravity-rotator](docs/migrating-from-pi-antigravity-rotator.md).

---

## Current Model Update

- **v4.9.4: Provider-scoped Antigravity ToS quarantines**: An explicit Antigravity Terms of Service suspension now quarantines only the Antigravity providers on the account (`google-antigravity` + `antigravity-agy`, persisted in `quarantinedProviders`) instead of flagging the whole account, so sibling credentials (Codex, Ollama, OpenCode Zen) keep routing, quota polling and probes. The quarantined providers stay blocked across restarts and re-authentication until lifted with **Lift provider quarantine** in the dashboard; existing whole-account `flagged` + sanction state migrates to the provider-scoped form on load. Manual operator quarantine still excludes the entire account. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.9.4))
- **v4.9.3: AGY 429 rotates only with an explicit quota reset time**: Requires a positive `Resets in …` duration in the `antigravity-agy` error message (`parseAgyResetMs`) before marking quota exhausted and rotating; untimed `429`s preserve quota, release the concurrency slot, wait 60s, and retry the same account within `streamRecoveryMaxRetries` without overwriting concurrent pool pins. Deferred AGY `429`s before the first model delta retry cleanly on the existing SSE stream without duplicating the opening chunk or replaying partial output, and exhausted same-account retries report `rate_limit_error` consistently across `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1beta`, and `/v1/images/generations`. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.9.3); [PR #66](https://github.com/tuxevil/tuxevil-rotator/pull/66) by [@javargasm](https://github.com/javargasm))
- **v4.9.2: `language_server 2.43.1` HTTP loopback, `agy 1.6.4` defaults & AGY retry exclusion**: Supports the breaking loopback transport change in `Antigravity.app` / `language_server 2.43.1` (where `--https_server_port 0` disables HTTPS in favor of `--http_server_port 0` plain loopback HTTP) while preserving `2.39.0` HTTPS compatibility, and bumps default versions and installer fallbacks to `2.43.1` / `CL 1051926885` / `agy 1.6.4`. Transient AGY `429` retries now exclude the already-throttled account across sticky retries and switch-cooldown waits (including `agy:`-prefixed models). Also clarifies LAN/headless Google Antigravity OAuth options (`/login-cli`, SSH port forwarding, or custom OAuth client) in the docs and CLI login output. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.9.2); [PR #64](https://github.com/tuxevil/tuxevil-rotator/pull/64) by [@javargasm](https://github.com/javargasm), [PR #65](https://github.com/tuxevil/tuxevil-rotator/pull/65))
- **v4.9.1: Image generation endpoint, Gemini image quota pool & gpt-6-luna policy-expiry hotfix**: Adds OpenAI-compatible `POST /v1/images/generations` (one native `generateContent` per image, `b64_json`, aspect ratio from `size`) and makes image-only models work through the Chat/Responses/Anthropic compat routes; image models now cooldown against their own `gemini-image` pool, so a Nano Banana weekly `429` can no longer drain the Gemini text pool. Hotfix: the documented-Free `gpt-6-luna` access rule expired at its `reviewAfter` date and silently blocked every unknown-plan Codex account (`503 All accounts exhausted` despite live quota) — re-verified against the OpenAI Help Center and extended to `2027-03-20` with boundary regression tests. Switch-cooldown deferrals now retry through the queue instead of failing prematurely, and AGY history folding keeps interleaved tool results atomic. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.9.1); [PR #62](https://github.com/tuxevil/tuxevil-rotator/pull/62) and [PR #63](https://github.com/tuxevil/tuxevil-rotator/pull/63) by [@javargasm](https://github.com/javargasm))
- **v4.9.0: AGY weekly-reset independent routing, switch cooldown guard, revoked auth & RPC hardening**: Keeps `agy:claude` and `agy:gemini` pools independent under `sticky-quota`/`sequential-quota`, prioritizes confirmed model ownership and soonest weekly resets (with bounded on-demand probing and clean recovery from `model not found` 500s), and reconciles blocking `0%` weekly exhaustion resets so shorter `5h` timers do not mask multi-day exhaustion. Adds `accountSwitchCooldownMs` (`TUXEVIL_ROTATOR_ACCOUNT_SWITCH_COOLDOWN_MS` + Settings UI) with bounded 120s FIFO queuing, persisted discovered tiers, revoked AGY OAuth detection (`hasValidAuth`, `cascadeModelConfigData.errorMessage`, and `internal` 500s → `401`) with a **Re-authenticate** button on Account Detail, `>64 KiB` `thinking_signature` stripping, lone surrogate sanitization, deferred `AgyRpcError` handling after the 1.5s pre-header grace, wedged worker recycling (`TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS`), and post-keepalive HTTP `499` tracking. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.9.0); [PR #61](https://github.com/tuxevil/tuxevil-rotator/pull/61) by [@javargasm](https://github.com/javargasm))
- **v4.8.3: Sticky pin survives account removal & active-window timer classification**: `removeAccount()` now shifts `stickyAccountIndex` with the account list (and clears it when the pinned account itself is removed), so removing an earlier account under `sticky-quota` no longer points the pin at the next account and rotates away from a still-healthy account. AGY quota rows now prefer active windows on equal-percent ties when classifying `timerType` (active 100% weekly beats inactive 100% 5h instead of misclassifying as `5h`), with the same tie-break in quota-reset reconciliation. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.8.3); [PR #60](https://github.com/tuxevil/tuxevil-rotator/pull/60) by [@javargasm](https://github.com/javargasm))
- **v4.8.2: AGY 256-message folding, unary keepalive timing & security fixes**: Tool-heavy `antigravity-agy` histories no longer exceed the Language Server's 256-message cap — no more synthetic assistant-turn expansion, and older turns fold into a leading summary with model→tool batches kept atomic (lossy: 400-char truncation, 24k summary cap). Unary `GetModelResponse` now flushes SSE headers after a 1.5s grace with an immediate `: keepalive` instead of holding them up to 5s, eliminating the ~4.8s client-timeout HTTP 499s; compat SSE abort detection ignores normal request half-close, and aborted attempts log `END status=499` with context. Default Antigravity version and binary-installer fallback bumped to 2.39.0, plus CodeQL #65/#66 fixes and `minimatch` 11.0.8. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.8.2); [PR #59](https://github.com/tuxevil/tuxevil-rotator/pull/59) by [@javargasm](https://github.com/javargasm))
- **v4.8.1: Conversation guard hotfix**: Stops ordinary account rotation from answering `409 compact_session_required` in the middle of a multi-turn conversation. The guard is now advisory by default, so rotation serves the next turn, while `TUXEVIL_ROTATOR_CONVERSATION_GUARD=strict` restores the opt-in `409` contract for clients that can compact and `off` disables link tracking. Old conversation links are discarded on load and links to removed accounts no longer dead-end a session. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.8.1))
- **v4.8.0: Antigravity AGY (`antigravity-agy`) provider, `agy 1.5.25` parity, `/v1/credits`, and dashboard UX**: Adds the `antigravity-agy` provider combining `cc-switch`-compatible vault/stash/keychain rotation (`agy-accounts.json` / `agy-login-stash.json`, plus encrypted Postgres persistence) with Antigravity's official `language_server` Connect-RPC runtime (isolated per-worker `HOME` token storage, on-demand cross-OS `language_server`/`agy` binary installation, `GetAvailableModels` discovery, `GetUserStatus` tier detection, unary `GetModelResponse` tool-call routing with 5s pre-header grace, active-target quota polling, and 60s `quota-only` refresh). Also adds `google-antigravity` `agy 1.5.25` session/Clearcut parity, `GET /v1/credits`, persistent quota/reset restoration, `sticky-quota` short-cooldown pinning, provider-aware `AddAccountDialog`, per-pool/per-window quota progress bars, per-account Refresh quota / Check access controls, per-provider removal, and `flaggedAt` ban timestamps. See [`docs/integrations/antigravity-agy.md`](docs/integrations/antigravity-agy.md). ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.8.0); [PR #58](https://github.com/tuxevil/tuxevil-rotator/pull/58) by [@javargasm](https://github.com/javargasm))
- **v4.7.0: Antigravity 2.37.0 parity, account protection, and conversation continuity**: Aligns Google Antigravity requests and streaming with client version 2.37.0, including tool schemas/roles, thinking levels, model aliases, OAuth/onboarding, token counting, gzip, and continuation streams. Adds ToS-sanction quarantine and clearer verification/location handling, opt-in Google kickstart (`TUXEVIL_ROTATOR_GOOGLE_KICKSTART=true`), and a conversation guard that prevents uncompacted sessions from silently moving between accounts across Chat Completions and Responses (including streaming). ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.7.0); [PR #56](https://github.com/tuxevil/tuxevil-rotator/pull/56) by [@javargasm](https://github.com/javargasm))
- **v4.6.2: Dashboard attention cleanup & retired-model pruning**: Prunes retired unowned models from persisted `modelState` and `routingDiagnostics`, ignores expired cooldowns/breakers in diagnostics, suppresses `No account can serve <model>` alerts for retired models or providers intentionally turned off on the Models page, and removes the obsolete Ollama Cloud `Free-tier model access` notice. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.6.2))
- **v4.6.1: Gemini/Antigravity reliability & agent tool-loop fixes**: Fixes infinite agent tool-calling loops by matching sanitized `tool_call_id` values in `thoughtSignatureCache` (expanded to 10,000 entries) and removing silent 500-character tool output truncation in the missing-signature fallback. Sanitizes third-party agent harness preambles (`OpenClaw`, `Claude Code`, `OpenCode`, `Hermes Agent`, `pi`) in Antigravity `systemInstruction` that triggered bare upstream `429 RESOURCE_EXHAUSTED` rejections, applies a 60s transient cooldown without zeroing quota on bare `RESOURCE_EXHAUSTED`, rotates cleanly on `MODEL_CAPACITY_EXHAUSTED`, and adds a 90s first-event timeout for stalled Antigravity streams. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.6.1))
- **v4.6.0: OpenCode Zen dynamic model discovery**: Discovers the complete chat model catalog (free and paid) dynamically from OpenCode Zen (`https://opencode.ai/zen/v1/models`) at startup, on quota polling, and upon manual refresh from the Models page. Incorporates real upstream context windows (up to 1M+ tokens), multimodal/tool/reasoning flags, and wire format negotiation (`chat-completions` or `responses`). Sibling provider collision filtering prevents traffic hijacking for models actively served by Codex or Ollama while preserving visibility and control on the dashboard. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.6.0))
- **v4.5.0: AICode support, Antigravity parity, and sticky-quota draining**: Adds Google AICode Phases 1–4 (OAuth `aicode` scope, `aicode.googleapis.com` client, payload/SSE translation, dual routing with CCPA fallback, and `v1alpha:fetchQuotaStatus` polling), dynamic Antigravity quota groups/windows with per-window dashboard breakdowns, `sticky-quota` sequential draining, SSE keepalive (`sseKeepaliveIntervalMs`), and a `USE_AICODE` toggle. Aligns wire headers, prompts, tracking, retries, and single-account retry curves with the current Antigravity client; stops cascading 401/403 responses, hardens proxy/streaming/compat/telemetry paths, and resolves CodeQL sanitization and logging alerts. Thanks to [@javargasm](https://github.com/javargasm) for [PR #55](https://github.com/tuxevil/tuxevil-rotator/pull/55). ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.5.0))
- **v4.4.9: Claude paid-tier kickstart fallback, telemetry accuracy, and OpenCode recovery**: Use account-aware Claude Sonnet 5.5 kickstart candidates for paid tiers with safe model-specific fallbacks and backoff, without changing Gemini's primary or switching models on quota-exhaustion 429s. Correct paid-tier and install telemetry aggregation, and retry OpenCode model discovery after transient startup failures while retaining the last good catalog. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.9))
- **v4.4.8: Invalid-provider flag loop fix & telemetry receiver overhaul**: Stop quota polling and auto-warmup kickstarts from looping every 5 minutes on already-invalidated or disabled providers (emitting flag telemetry only on transitions and clearing invalidation across all providers on re-auth). Overhaul the standalone telemetry receiver with a cyberpunk/retro-console UX across `/dashboard`, `/notifications`, and `/stats`, fix flag double-counting and request inflation, add 24h sliding-window flag-loop deduplication, and harden security (Stored XSS fix, prototype-safe pricing, constant-time auth + brute-force lockout, trusted-proxy rate limiting, CSP/SRI, scoped CORS, and HTTP timeouts). ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.8))
- **v4.4.7: Artificial Analysis scores, static specs, and dashboard colors**: Refresh the Artificial Analysis Intelligence Index routing-quality snapshot (`2026-11-23`) with exact per-effort scores for Gemini 4 (`neon`, `hydrogen`, `carbon`, `argon`), Gemini 3.8 Flash, Claude 5.5, and OpenAI `gpt-6.1`/`gpt-6.2`, and add static model specs, context windows, and distinct dashboard chart colors for Gemini 4, Claude 5.5, GPT-6.1/6.2, and newer Ollama Cloud models. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.7))
- **v4.4.6: Model pricing refresh**: Add official November 2026 pricing and family fallbacks for Gemini 4 (`neon`, `hydrogen`, `carbon`, `argon`), Claude 5.5 (`opus`, `sonnet`), OpenAI `gpt-6.1`/`gpt-6.2`, and newly published Ollama Cloud models in both the rotator and standalone telemetry receiver. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.6))
- **v4.4.5: Antigravity reasoning effort metadata**: Publish `meta.reasoning_efforts` and `meta.default_reasoning_effort` for Antigravity `effortRouting` aliases and adaptive `-tiered` Gemini models in `GET /v1/models`, and merge discovered effort controls in the OpenCode discovery plugin so Gemini and Claude models expose effort variants. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.5))
- **v4.4.4: Gemini image output**: Deliver generated images through OpenAI Chat, OpenAI Responses, and Anthropic Messages, with support for editing an image on a follow-up turn. Native Gemini responses return structured image parts. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.4))
- **v4.4.3: Account model access and routing visibility**: Enforce provider plan eligibility for direct requests, selection, and retries across Antigravity and Codex. Admission rejections now appear in request history, and cooldown estimates use accounts eligible for the requested model. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.3))

- **v4.4.2: Model access dashboard**: A redesigned Model access panel with live checks, account evidence, clearer rules and safer plan saving. Thanks to [@CyR1en](https://github.com/CyR1en) for [PR #49](https://github.com/tuxevil/tuxevil-rotator/pull/49). ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.2))

- **v4.4.1: Telemetry reliability**: Prevent failed or timed-out flag telemetry requests from terminating the rotator, and update the development-only minimatch override. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.1))
- **v4.4.0: Benchmark-informed auto routing, provider access, and usage visibility**: Rank eligible models with Artificial Analysis scores and effort-aware, quota-conscious fallbacks; enforce provider/account entitlements; add access diagnostics and aggregated usage-limit views. Includes bounded auto recovery and session continuity, Ollama empty-output handling, and prompt-compression improvements. The Playground now follows the dashboard design system. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.4.0); [PR #46](https://github.com/tuxevil/tuxevil-rotator/pull/46) by [@CyR1en](https://github.com/CyR1en))

- **v4.3.0: Dashboard Playground, Codex reasoning connectors, and persistent Antigravity catalogs**: Test enabled models from `/dashboard/playground` across Chat, 2–3 model Compare, 5-case Chat Completions Compliance, and Audio Transcription (file upload including `.oga`/`.ogg` plus browser microphone recording) with IndexedDB workspaces, JSON export/import, shared design-system components, expandable compliance result tables, and request/response/routing inspection. `GET /v1/models` now publishes Codex reasoning effort metadata (`low`, `medium`, `high`, `xhigh`, `max`) and propagates it through `install-opencode`, the OpenCode 2 discovery plugin, and `install-agent` (including the new `openclaw` target). Also strips data URL prefixes on Ollama vision image payloads and restores validated Antigravity model snapshots per account before the first quota poll with updated client headers and pricing estimates. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.3.0); [PR #42](https://github.com/tuxevil/tuxevil-rotator/pull/42) by [@javargasm](https://github.com/javargasm), [PR #43](https://github.com/tuxevil/tuxevil-rotator/pull/43), [PR #46](https://github.com/tuxevil/tuxevil-rotator/pull/46) by [@CyR1en](https://github.com/CyR1en))

- **v4.2.2: Security updates and dynamic model discovery**: Requires patched Node.js releases (22.23.4+, 24.22.1+, or 26.12.1+ on their supported release lines), updates Undici to 7.30.1, and prevents long URL slash sequences from blocking the OpenCode discovery plugin. Antigravity models now follow live account catalogs, and installers use the OpenCode 2 plugin API. Upgrade Node.js and restart existing rotator services after updating the package. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.2.2); [PR #41](https://github.com/tuxevil/tuxevil-rotator/pull/41) by [@CyR1en](https://github.com/CyR1en))

- **v4.2.0: Effort routing editor**: Create, edit, rename and disable effort aliases from the Models page, with route previews and unsaved-edit protection. Claude-style requests now select variants from `output_config.effort` or thinking budgets, and model configuration edits apply immediately. Includes automatic discovery of future Codex GPT models across account catalogs. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.2.0); [PR #40](https://github.com/tuxevil/tuxevil-rotator/pull/40) by [@CyR1en](https://github.com/CyR1en))

- **v4.1.0: Models and provider controls**: Manage provider order, provider and per-account switches, individual model availability, and review of newly discovered models at `/dashboard/models`. Controls apply to aliases, automatic routing, native requests, audio, benchmarks, and warm-up. Includes Ollama credit-balance polling and clearer Codex reauthentication status. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.1.0); [PR #39](https://github.com/tuxevil/tuxevil-rotator/pull/39) by [@CyR1en](https://github.com/CyR1en))

- **v4.0.0: Redesigned WebUI**: A complete dashboard refresh with live routing health, account management, request history, usage analytics, shareable views, and a responsive Preact interface. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v4.0.0); [PR #38](https://github.com/tuxevil/tuxevil-rotator/pull/38) by [@CyR1en](https://github.com/CyR1en))
- **v3.11.0: automatic agent setup and OpenCode model discovery**: Configure detected or selected agents locally or over SSH with `install-agent`; OpenCode can populate its model catalog from the rotator's live `/v1/models` endpoint. OpenCode Zen requests also forward the real session context and use a consistent User-Agent. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.11.0))
- **v3.10.0: Claude tools, account-flag diagnostics, and audio reliability**: Fixed Claude Opus 4.6 Thinking tool-schema errors; account verification reasons now persist and flow into anonymous telemetry with a protected recent-incidents dashboard; audio transcription and WebSocket streaming use active Antigravity accounts with Language Server fallback. ([Release notes](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.10.0); audio hardening in [PR #36](https://github.com/tuxevil/tuxevil-rotator/pull/36) by [@javargasm](https://github.com/javargasm))
- **Rotator-Backed Audio Transcription and Live-Streaming Hardening**: Batch transcription and live WebSocket sessions use active Antigravity accounts with Language Server fallback after rotator errors and timeouts. Virtual-key scopes follow the executed model; live streams preserve segment order, echo Ping payloads, and avoid fallback after client cancellation. ([PR #36](https://github.com/tuxevil/tuxevil-rotator/pull/36) by [@javargasm](https://github.com/javargasm))
- **OpenAI Codex GPT-6 catalog**: Added GPT-6 Astra, Sol, and Luna to the Codex options while keeping GPT-5.6 Sol, Terra, and Luna available. ([v3.9.0](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.9.0))
- **TypeSafe Jev Auto-Routing Improvements & Shadow Mode**: Decoupled dynamic effort and model judgments for `model: "auto"`, corrected target selection to strictly honor Jev's judgment, bounded decision payloads with strict non-text redaction, and introduced an opt-in shadow mode with observability headers (`X-Rotator-Model-Selection: shadow`). See [TypeSafe Jev model selection](docs/configuration.md#typesafe-jev-model-selection) and [v3.9.0](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.9.0).
- **Single-Account Transport Retry Recovery**: Transient upstream network failures now retry the current account with cancellable jittered exponential backoff when no alternate account is available, covering native proxy, compatibility, and Code Assist routes. ([PR #35](https://github.com/tuxevil/tuxevil-rotator/pull/35) by [@toRolex](https://github.com/toRolex))
- **Cached Token Usage Propagation**: Google Antigravity cached prompt usage is preserved as `cachedContentTokenCount` for native Gemini responses and as cache-read details across OpenAI, Anthropic, and OpenCode Zen Responses compatibility routes. ([PR #34](https://github.com/tuxevil/tuxevil-rotator/pull/34) by [@toRolex](https://github.com/toRolex); follow-up compatibility fixes included in [v3.7.2](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.7.2))
- **OpenCode Zen catalog sync**: Added `big-pickle` and removed the retired `deepseek-v4-flash-free` and `hy3-free` entries; `muse-spark-1.3-contributor-free` is now routed through the Responses endpoint with full Chat, Responses, and Anthropic surface compatibility. ([v3.7.1](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.7.1))
- **Tier-first routing under concurrency**: Concurrent least-loaded account selection now enforces tier priority, and persisted lower-tier assignments are re-evaluated while idle. ([v3.7.1](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.7.1))
- **Codex kickstart lifecycle**: Unstarted Codex quota timers are kicked off on startup and stale kickstart responses are drained to avoid blocking subsequent requests. ([v3.7.1](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.7.1))
- **Gemini 3.8 Flash Support**: Native Antigravity model IDs `gemini-3.8-flash-high`, `gemini-3.8-flash-medium`, and `gemini-3.8-flash-low`, with 1M-token context, 65,536-token output, pricing, quota routing, dashboard visualization, and telemetry support. Gemini 3.5 Flash has been removed from the user-facing catalog to match Antigravity 2.11. ([PR #28](https://github.com/tuxevil/tuxevil-rotator/pull/28) by [@CyR1en](https://github.com/CyR1en))
- **Dynamic Antigravity Discovery**: Successful quota polls reconcile live model IDs and metadata per full account identity. Newly advertised models appear in `/v1/models` and route only to accounts that advertised them; removed models disappear without falling back to the generic Gemini pool. Configured `modelSpecs` substring overrides retain precedence. The original Gemini 3.5 discovery restriction was lifted in [PR #42](https://github.com/tuxevil/tuxevil-rotator/pull/42); availability now follows upstream snapshots. ([PR #29](https://github.com/tuxevil/tuxevil-rotator/pull/29) by [@javargasm](https://github.com/javargasm))
- **Dynamic Catalog Hardening**: Quota snapshots reject malformed data while preserving the last known-good state, stale account responses are ignored, and dynamic model ownership and quota-safety state survive restarts without routing a model through an account that did not advertise it. ([PR #30](https://github.com/tuxevil/tuxevil-rotator/pull/30) by [@javargasm](https://github.com/javargasm))
- **Partial Model Specification Overrides**: `modelSpecs` entries can override selected output, thinking, and context fields while inheriting the remaining effective runtime, static, or family metadata. Overrides are preserved through configuration normalization and persistence. ([PR #31](https://github.com/tuxevil/tuxevil-rotator/pull/31) by [@javargasm](https://github.com/javargasm))
- **Effort-Based Model Routing**: Optional `effortRouting` aliases dispatch requests to concrete model variants from `reasoning_effort`, while preserving the alias for clients and tracking quotas against the resolved target. See [Effort-Based Model Routing](docs/configuration.md#effort-based-model-routing). ([PR #32](https://github.com/tuxevil/tuxevil-rotator/pull/32) by [@CyR1en](https://github.com/CyR1en))
- **Optional TypeSafe Jev Routing**: `model: "auto"` can semantically select a currently routable model across active providers for OpenAI, Anthropic, and Gemini compatibility routes, with encrypted `/login-cli` configuration and deterministic fail-open fallback. See [TypeSafe Jev model selection](docs/configuration.md#typesafe-jev-model-selection) and [v3.8.0](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.8.0).
- **OpenAI-Compatible Audio Transcription and Live Streaming**: Added batch transcription and bidirectional WebSocket audio streaming through the local Antigravity observer model, with model aliases, transcript telemetry, CORS/preflight support, low-latency headers, and lifecycle/security coverage. ([PR #33](https://github.com/tuxevil/tuxevil-rotator/pull/33) by [@javargasm](https://github.com/javargasm))
- **Partial Quota Snapshot Recovery**: Reset-only Google quota entries are treated as exhausted instead of being discarded, and omitted pools remain available from the last known-good snapshot.
- **Independent Pool Cooldowns**: Shared Claude and Gemini pools reconcile cooldowns independently, so one exhausted pool does not block its sibling and fresh provider reset deadlines are honored. ([v3.6.1](https://github.com/tuxevil/tuxevil-rotator/releases/tag/v3.6.1))

## v3.2 Highlights

- **Gemini 3.7 Flash Support**: Full support for Google's Gemini 3.7 Flash models (`gemini-3.7-flash`, `gemini-3.7-flash-tiered`, `gemini-3.7-flash-high`, `gemini-3.7-flash-medium`, `gemini-3.7-flash-low`) with reasoning effort / thinking level translation, pricing, dashboard visualization, and telemetry.
- **OpenCode Zen Provider**: Added `opencode-zen` provider support with dynamic discovery of all free and paid chat models via `https://opencode.ai/zen/v1/models`, static API key validation, onboarding UI tabs in `/login` and `/login-cli`, real-time quota tracking, and cost tracking.
- **Streaming Tool Call Reliability**: Stateful preservation of tool call names and IDs across fragmented SSE chunks in multi-turn tool calling sessions.
- **Standardized Rate-Limit Retries**: Error responses for 429 now provide `retryAfterMs` and `retry_after_seconds` headers and payload data for fine-grained cooldown handling.
- **Provider Precedence Order**: Standardized provider order across quota pools, credentials, and UI displays (`google-antigravity` -> `ollama` -> `opencode-zen` -> `openai-codex`).

## v3.0 Highlights

- **Parent-Account Credential Model**: Each account (email) is now the parent entity and may hold per-provider credentials — a single human with both a Google Antigravity OAuth token and an Ollama Cloud API key lives in one account row. Login (`login --provider <id>`) and the legacy importer merge credentials onto existing accounts instead of duplicating by email.
- **Antigravity quota pools consolidated by family**: One quota bucket per family — `claude` (every Claude variant + gpt-oss) and `gemini` (every Gemini variant) — instead of one per model. The Antigravity quota API reports the same bucket for all of them, and the dashboard's consolidated RAW POLL line now shows both providers at once, with Antigravity pools first and Ollama last.
- **Ollama model pricing in `MODEL_PRICING`**: Spend summaries now report real USD for Ollama traffic (18 entries ported from the predecessor project's catalog of paid prices). Unknown models still return 0.
- **Routing robustness**: Dispatch for Ollama models now keys on the live catalog (`rotator.getOllamaModels()`), so models without `:` in the name (`minimax-m3`, `kimi-k3`, `glm-5.1`, `nemotron-3-super`, `deepseek-v4-pro`) no longer leak to the Antigravity adapter. Multi-turn tool-call requests now parse `function.arguments` to a real object before forwarding, since Ollama's Go API rejects OpenAI-style JSON-encoded strings.

## v2.7 Highlights

- **Multi-Provider Support**: The rotator routes through Google Antigravity, Ollama Cloud, and an isolated OpenAI Codex OAuth pool, with per-provider model catalog resolution and no automatic cross-provider fallback.
- **Provider Compatibility**: Ollama models use native `api/chat` NDJSON, while Codex models use native Responses HTTP/SSE with explicit Chat Completions conversion. `GET /v1/models` marks provider ownership for both catalogs.
- **Legacy Account Migration**: On startup, Ollama Cloud accounts from `~/.ollama-rotator/accounts.json` (the predecessor product, overridable via `OLLAMA_ROTATOR_DIR`) are imported automatically and merged onto the matching email — `provider: "ollama"`, preserving `label`/`tier`/`type`. Re-import is idempotent.
- **Flat-shape compatibility**: Existing configs with the legacy flat field layout (`apiKey`/`refreshToken` at the top level) are still accepted and normalized on load to the parent-account credential model.

## v2.6 Highlights

- **Lossless Prompt Compression**: Optional Lite and RTK compression modes preserve code-critical content while reducing prompt size. Enable `compressionMode` in `accounts.json` or override a request with `X-Rotator-Compression: lite`, `rtk`, or `rtk+lite`.
- **Operational Observability**: `X-Rotator-*` response headers expose routing, latency, token, cost, health, idempotency, and compression metrics without changing response bodies.
- **Reliable Request Handling**: Configurable pre-flush stream recovery, duplicate-request idempotency, asynchronous persistence, and an active-account benchmark improve production operations.
- **Dashboard Workspaces**: Refined Accounts, Virtual Keys, Spend Logs, telemetry, and notification experiences with responsive layouts, filtering, and consistent PII masking.
- **Security Hardening**: Refresh tokens now use salted `scrypt` plus AES-256-GCM for new encrypted records, legacy encrypted tokens remain readable, and public error responses no longer expose internal details.

## v2.5 Highlights

- **Automated GHCR Multi-arch Builds**: Official Docker images (`linux/amd64`, `linux/arm64`) automatically built and published to GitHub Container Registry.
- **Pre-built Docker Deployment**: Updated `docker-compose.yml` to pull pre-built GHCR images directly out-of-the-box.

## v2.4 Highlights

- **Virtual Keys & Scoped Access Control**: Generate scoped API keys (`rk-...`) with per-key model authorization rules and user tracking.
- **Spend Logging & Audit Inspector**: PostgreSQL audit trail of all requests, token metrics, TTFB/Total duration, Base64 media sanitization, 6-decimal USD cost breakdown, and Request/Response payload viewer.
- **Multi-page Web Dashboard**: Unified header navigation connecting Accounts, Virtual Keys, and Spend Logs, featuring customizable column visibility, search/filtering, and instant PII masking.
- **PostgreSQL Persistence Backend**: Enable `TUXEVIL_ROTATOR_DATABASE_URL` for high-concurrency key validation, persistent spend logging, and retention policies.

---

### Compression and token encryption

Compression is disabled by default. To enable a default mode, add this field to `accounts.json`:

```json
{
  "compressionMode": "lite"
}
```

For a single request, send `X-Rotator-Compression: lite`, `rtk`, or `rtk+lite`. The response reports the selected mode and savings through `X-Rotator-Compression-*` headers.

To encrypt refresh tokens at rest, set a secret before starting the rotator. A 64-character hexadecimal key is recommended:

```bash
export TUXEVIL_ROTATOR_ENCRYPTION_KEY="$(openssl rand -hex 32)"
tuxevil-rotator start
```

Existing `enc:v1` records remain decryptable during migration; newly written records use `enc:v2`.

> **Legacy env vars still work:** `PI_ROTATOR_ENCRYPTION_KEY` is honored as a fallback so existing setups keep working without changes.

---

## Features

- **Multi-provider gateway** — OpenAI-compatible endpoint (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`) plus native Ollama (`/api/chat`) routes; any agent or tool can use either
- **Google Antigravity accounts** — OAuth load balancing across a pool, with per-model independent routing
- **Ollama Cloud accounts** — Static-API-key accounts (`login --provider ollama`) for the Ollama Cloud catalog (`gpt-oss`, `gemma4`, `kimi-k3`, `minimax-m3`, `qwen3.5`, `glm-5`, `mistral-large-3`, `nemotron-3`, `deepseek-v4`)
- **Parent-account credentials** — One email, many providers; the same human with Google OAuth and an Ollama key is one row in `accounts.json`, with `credentials: [{provider, apiKey|refreshToken, projectId}]` instead of duplicate rows by email
- **Provider-agnostic rotation** — The rotation engine treats Antigravity and Ollama uniformly. The next free-tier provider with a per-account credential and a quota API slots in as a new `--provider` value without forking the engine.
- **Multi-account load balancing** — Distributes traffic across a pool of accounts with per-model independent routing
- **One-command account setup** — `tuxevil-rotator login` auto-discovers (or provisions) the Cloud Code companion project for brand-new Google accounts; `login --provider ollama` adds an Ollama Cloud API key to an existing email or creates a new one
- **Smart rotation & health scoring** — Six routing policies (`timer-first`, `tier-first`, `quota-first`, `hybrid`, `sequential-quota`, `sticky-quota`) with composite health scores per account
- **Real-time quota monitoring** — Polls each provider's quota API on its own cadence; Antigravity quota pools are consolidated by family (`claude`, `gemini`) and Ollama reports monthly usage
- **Infringement & abuse detection** — Flags accounts on enforcement signals and triggers protective pause to preserve the rest of the pool
- **Virtual Keys & access control** — Issue scoped `rk-...` keys for teams, agents, or CI pipelines with per-key model restrictions
- **Spend logging & audit inspector** — Full request/response audit trail with 6-decimal USD cost estimates for both Antigravity and Ollama traffic (requires PostgreSQL)
- **Legacy importer** — On startup, automatically merges Ollama Cloud accounts from `~/.ollama-rotator/accounts.json` (the predecessor product) onto existing accounts, idempotently
- **Web dashboard** — Live routing health and per-model quota runway, account cards with one-click fixes, a live request tail, token usage and savings, latency (p50/p95), an activity heatmap, and per-model routing decisions
- **State persistence** — Survives restarts; routing assignments, cooldowns, and flags saved to disk or PostgreSQL
- **Tool/function calling** — Fully supported in OpenAI and Anthropic formats, including multi-turn and parallel tool calls, with reliable function-name resolution for tool responses across turns. Ollama forwards `function.arguments` as a parsed object (OpenAI sends it as a JSON string and Ollama's Go API rejects that).
- **Reasoning/thinking visibility** — Interleaved thinking blocks exposed as `reasoning_content` / `thinking_delta` in real time

[Full feature list →](docs/how-it-works.md)

## Quick Start

**Requirements:** Node.js 22.23.4+ on 22.x, 24.22.1+ on 24.x, or 26.12.1+ for npm/source installs. The Docker image uses Node 22.23.4. These releases fix the [Brotli decoder vulnerability, CVE-2026-111497](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases). Restart the rotator after upgrading Node.js.

> **Non-technical? Don't follow the steps — paste a prompt instead.** Copy the ready-made install prompt from [`docs/agent-install-prompt.md`](docs/agent-install-prompt.md) (English and Spanish versions) into your AI agent — OpenCode, Codex, Claude Code, Cursor, Cline… — and it installs the rotator, walks you through the account logins, runs it as a background service, and wires your agent to it automatically.

### Option A: npm

```bash
npm install -g tuxevil-rotator
tuxevil-rotator login                                              # Google Antigravity (default)
tuxevil-rotator login --provider antigravity-agy --import-cc-switch # Antigravity AGY (or --import-keychain)
tuxevil-rotator login --provider ollama                             # Ollama Cloud (static API key)
tuxevil-rotator login --provider openai-codex                       # ChatGPT OAuth (isolated Codex pool)
tuxevil-rotator login --provider opencode-zen                      # OpenCode Zen (static API key)
tuxevil-rotator start
```

Ollama Cloud accounts from a previous `~/ollama-rotator` install are imported automatically at startup — no manual step required.

On a remote, LAN, or headless host? Use the dashboard's `/login-cli` page or `ssh -L 51121:localhost:51121 <host>` for Google Antigravity login — see [LAN / Headless / Remote Hosts](docs/adding-accounts.md#lan--headless--remote-hosts).

> **Coming from `pi-antigravity-rotator`?** Install the new package, then run the guided migration:
>
> ```bash
> npm install -g tuxevil-rotator
> tuxevil-rotator migrate
> tuxevil-rotator doctor
> ```
>
> The migration copies legacy config files without deleting them. The new package also keeps the old CLI as a deprecation shim and honors legacy environment variables and paths. See the [Migration guide](docs/migrating-from-pi-antigravity-rotator.md).

### Option B: Docker

```bash
mkdir -p docker-data
docker compose up -d
```

### Option C: Source

```bash
git clone https://github.com/tuxevil/tuxevil-rotator.git
cd tuxevil-rotator
npm install
npm run login                                                      # Google Antigravity
npm run login -- --provider antigravity-agy --import-cc-switch     # Antigravity AGY (cc-switch or --import-keychain)
npm run login -- --provider ollama                                 # Ollama Cloud
npm run login -- --provider openai-codex  # OpenAI Codex OAuth
npm run login -- --provider opencode-zen # OpenCode Zen
npm start
```

Dashboard opens at `http://localhost:51200/dashboard`

[Full deployment guide →](docs/deployment.md) · [Adding accounts →](docs/adding-accounts.md)

---

## Connect Your Agent

Point any OpenAI-compatible agent to `http://localhost:51200/v1` with API key `tuxevil` (or a [Virtual Key](docs/virtual-keys.md)):

You can configure supported local agents automatically with:

```bash
tuxevil-rotator install-agent --target auto
# Select agents explicitly (includes model reasoning capabilities):
tuxevil-rotator install-agent --target opencode,hermes,openclaw
```

Use `--target all` or a comma-separated list (`opencode,hermes,openclaw,pi,codex`) to choose clients. Add `--host <hostname> --user <ssh-user>` to configure them over SSH, or `--dry-run` to review the generated installer first. For OpenCode's live model catalog, use `tuxevil-rotator install-opencode`; see the [OpenCode integration guide](docs/integrations/opencode.md).

> **Rather have your agent do all of this?** The [`agent-install-prompt`](docs/agent-install-prompt.md) is a copy-paste prompt (English/Spanish) that makes any coding agent perform the whole setup for a non-technical user: install, account logins with hand-holding, background service, agent wiring, and verification.

| Agent | Guide |
|-------|-------|
| Pi | [docs/integrations/pi.md](docs/integrations/pi.md) |
| OpenCode | [docs/integrations/opencode.md](docs/integrations/opencode.md) |
| Hermes | [docs/integrations/hermes.md](docs/integrations/hermes.md) |
| OpenClaw | [docs/integrations/openclaw.md](docs/integrations/openclaw.md) |
| Cursor | [docs/integrations/cursor.md](docs/integrations/cursor.md) |
| Claude Code | [docs/integrations/claude-code.md](docs/integrations/claude-code.md) |
| Codex (OpenAI CLI) | [docs/integrations/codex.md](docs/integrations/codex.md) |
| Cline | [docs/integrations/cline.md](docs/integrations/cline.md) |
| Roo Code | [docs/integrations/roo-code.md](docs/integrations/roo-code.md) |
| Continue | [docs/integrations/continue.md](docs/integrations/continue.md) |
| Aider | [docs/integrations/aider.md](docs/integrations/aider.md) |
| Open WebUI | [docs/integrations/open-webui.md](docs/integrations/open-webui.md) |

---

## Architecture

```mermaid
graph LR
    A[Your Agent] -->|OpenAI / Anthropic API| B["tuxevil-rotator<br/>localhost:51200"]
    B -->|Smart Routing| C[Google Account 1]
    B -->|Smart Routing| D[Google Account 2]
    B -->|Smart Routing| E[Ollama Cloud Account 1]
    B -->|Smart Routing| F[Ollama Cloud Account 2]
    B -->|Smart Routing| G[... up to N]
    C --> H[Google Antigravity]
    D --> H
    E --> I[Ollama Cloud]
    F --> I
    G --> I

    H -.Quota API<br/>every 5 min.-> B
    I -.Usage API<br/>every 5 min.-> B
```

Ollama Cloud quotas come from `GET /api/balance`: the dashboard shows included credit balances, purchased credits, and provider-reported renewal dates. `GET /api/usage` now reports historical consumption rather than remaining quota. Unrecognized quota responses retain the last known values.

Each model routes to its own best available account independently. The same email can hold both a Google OAuth credential and an Ollama Cloud API key (parent-account model) — the rotator picks the right credential at request time based on the destination model.

How model routing works:
- **Antigravity pool** — Claude variants (`claude-opus-4-6-thinking`, `claude-sonnet-4-6`, `gpt-oss-120b`) share the `claude` quota bucket; Gemini variants share the `gemini` bucket.
- **Ollama pool** — Any model returned by `https://ollama.com/api/tags` (e.g. `gemma4:31b`, `gpt-oss:20b`, `minimax-m3`, `kimi-k3`) routes to an Ollama credential.
- The pool is selected by the destination model's provider; a single account with both credentials participates in both pools.

[How it works in detail →](docs/how-it-works.md)

---

## Dashboard

After starting the proxy, open `http://localhost:51200/dashboard` and sign in with the admin token (`TUXEVIL_ROTATOR_ADMIN_TOKEN`). A link of the form `/dashboard?token=<token>` signs in directly; either way the browser gets a session cookie and the token is removed from the URL.

- **Overview** — whether routing works right now, one row per model pool (Claude, Gemini, Codex, Ollama, OpenCode) with pooled quota, the account serving it, what is next in line, the next reset and how long the quota lasts at the current rate, plus a list of what needs you with the fix one click away
- **Accounts** — cards with each account's quota per model, or a compact sortable list; each account opens a drawer with its quota windows, routing decisions, health breakdown, limits and every action (re-enable, restore, start idle windows, tier, quarantine, remove)
- **Models** — provider order, provider and per-account switches, individual model switches, quota and health summaries, and optional review of newly discovered models
- **Playground** — interactive Chat (with vision and tools inspection), side-by-side 2–3 model Compare, 5-case Chat Completions API Compliance, and Audio Transcription (file upload and microphone recording) with browser-saved workspaces and JSON export/import
- **Requests** — a live tail of requests and rotator events, and with PostgreSQL the full history with payloads and per-key totals
- **Usage** — token volume by model with 1h–30d ranges, estimated savings at list prices, latency percentiles and a 60-day activity heatmap
- **Virtual keys** and **Settings** — key management, routing controls and policy, a benchmark, and the raw configuration file

Press <kbd>⌘K</kbd> (<kbd>Ctrl</kbd>+<kbd>K</kbd>) to jump to any page or account or run a quick action, and the bell in the top bar lists what needs you. Light and dark themes follow the system unless you pick one in the profile menu at the bottom of the sidebar; the privacy mask there (or `?mask=1`) hides names, emails and keys for screenshots.

![Dashboard](dashboard.png)

[Dashboard guide →](docs/dashboard.md)

## Virtual Keys & Spend Logging

With PostgreSQL, the gateway adds enterprise-grade access control and cost auditing.

```bash
# Set up PostgreSQL (or paste the prompt in docs/integrations/setup-postgresql.md into your AI agent)
export TUXEVIL_ROTATOR_DATABASE_URL="postgres://user:***@localhost:5432/rotatordb"

# Generate a scoped key
tuxevil-rotator keys generate --alias "cursor-agent" --models "gemini-3.6-flash-high"
# → rk-a1b2c3d4...
```

[Virtual Keys guide →](docs/virtual-keys.md) · [Setting up PostgreSQL →](docs/integrations/setup-postgresql.md)

---

## Documentation

| Topic | Link |
|-------|------|
| How It Works | [docs/how-it-works.md](docs/how-it-works.md) |
| Configuration | [docs/configuration.md](docs/configuration.md) |
| Dashboard | [docs/dashboard.md](docs/dashboard.md) |
| Virtual Keys & Spend Logging | [docs/virtual-keys.md](docs/virtual-keys.md) |
| API Reference | [docs/api-reference.md](docs/api-reference.md) |
| Compatibility Adapters | [docs/compatibility.md](docs/compatibility.md) |
| Deployment | [docs/deployment.md](docs/deployment.md) |
| Adding Accounts | [docs/adding-accounts.md](docs/adding-accounts.md) |
| Antigravity AGY (`language_server`) | [docs/integrations/antigravity-agy.md](docs/integrations/antigravity-agy.md) |
| Migration from pi-antigravity-rotator | [docs/migrating-from-pi-antigravity-rotator.md](docs/migrating-from-pi-antigravity-rotator.md) |
| Troubleshooting | [docs/troubleshooting.md](docs/troubleshooting.md) |
| Telemetry | [docs/telemetry.md](docs/telemetry.md) |
| One-Prompt Agent Install | [docs/agent-install-prompt.md](docs/agent-install-prompt.md) |
| PostgreSQL Setup | [docs/integrations/setup-postgresql.md](docs/integrations/setup-postgresql.md) |

---

## Why its called "tuxevil-rotator" now?

This project started as a focused, single-purpose rotator for pi coder agent and for Google Antigravity provider. As the rotation engine matured and the Ollama Cloud integration landed, the same engine applied cleanly to any free-tier provider with per-account credentials and a quota API. Renaming to `tuxevil-rotator` makes that generalization explicit: the provider is a plug-in, the rotation is the product.

A few things shaped the decision concretely:

- The original name (`pi-antigravity-rotator`) signaled "I only know one provider." That's no longer true.
- The account store moved to a parent-account model where one email can hold credentials for multiple providers. The product surface needed to follow.
- Open-sourcing the rotator as `pi-*` implied it was only interesting inside the `pi.dev` ecosystem. The engine itself is provider-agnostic and useful in any agent stack.

The name comes from the maintainer's nickname (`tuxevil`). It's also the namespace already used across this maintainer's other open-source work, so the rotator stops being a one-off and becomes part of a recognizable family of tools.

> **Want the longer story?** A deeper post on the rationale, the design tradeoffs, and the provider-pluggable architecture is on the maintainer's blog: [Why I renamed pi-antigravity-rotator to tuxevil-rotator](https://tuxevil.com/en/blog/tuxevil-rotator/).

---

## Star History

<a href="https://www.star-history.com/?repos=tuxevil%2Ftuxevil-rotator&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=tuxevil/tuxevil-rotator&type=date&theme=dark&legend=top-left&sealed_token=obDO-nvWTZErW7T7dgOBp_5AMavHuc70IWvLlTQs9wfbuB4-NINioIoVFjcHccMOcJGmL7mm8JGodxBWC4vWl2W5FW7C1i_xak0Mc0mOD2HIowLdL2VS07heeIUk3YibkZcN0qAFzMFcH_B6_4wgzT-t-jTrOUEntcsmoVgjfFCGUA7hduT3LtyOzQiW" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=tuxevil/tuxevil-rotator&type=date&legend=top-left&sealed_token=obDO-nvWTZErW7T7dgOBp_5AMavHuc70IWvLlTQs9wfbuB4-NINioIoVFjcHccMOcJGmL7mm8JGodxBWC4vWl2W5FW7C1i_xak0Mc0mOD2HIowLdL2VS07heeIUk3YibkZcN0qAFzMFcH_B6_4wgzT-t-jTrOUEntcsmoVgjfFCGUA7hduT3LtyOzQiW" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=tuxevil/tuxevil-rotator&type=date&legend=top-left&sealed_token=obDO-nvWTZErW7T7dgOBp_5AMavHuc70IWvLlTQs9wfbuB4-NINioIoVFjcHccMOcJGmL7mm8JGodxBWC4vWl2W5FW7C1i_xak0Mc0mOD2HIowLdL2VS07heeIUk3YibkZcN0qAFzMFcH_B6_4wgzT-t-jTrOUEntcsmoVgjfFCGUA7hduT3LtyOzQiW" />
 </picture>
</a>

---

## Support

If this tool has saved you API costs, consider supporting its development!

<a href="https://ko-fi.com/tuxevil" target="_blank"><img src="https://storage.ko-fi.com/cdn/kofi2.png?v=3" height="36" alt="Buy Me a Coffee at ko-fi.com" /></a> <a href="https://discord.gg/GgwVqTaKgK" target="_blank"><img src="https://img.shields.io/badge/Discord-7289DA?style=for-the-badge&logo=discord&logoColor=white" height="36" alt="Join Discord" /></a>

To donate an authorized account for testing across supported providers, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Contributors

Thanks to these amazing people who have contributed to the project:

- **[@CelestialCreator](https://github.com/CelestialCreator)** (Akshay) — Fixed admin token propagation on the hosted login landing page (`/login` to `/auth/antigravity/start`). ([PR #25](https://github.com/tuxevil/tuxevil-rotator/pull/25))
- **[@Codder-hermes](https://github.com/Codder-hermes)** — Fixed Claude Code tool-schema requests by stripping the unsupported JSON Schema `propertyNames` keyword for Gemini and Claude-via-Gemini routes, with regression coverage for both compatibility paths. ([PR #19](https://github.com/tuxevil/tuxevil-rotator/pull/19))
- **[@CyR1en](https://github.com/CyR1en)** (Ethan Bacurio) — Added Gemini 3.6, Gemini 3.7, and Gemini 3.8 Flash model families, shared quota-pool routing, pricing, dashboard support, integration documentation, effort-based model routing, the rebuilt WebUI, the Models page with provider/model controls and dispatch-time switch enforcement, the effort routing editor, Claude-style effort selection, live configuration updates, unsaved-edit navigation protection, Dashboard Playground design-system alignment (shared components, expandable compliance results table, request/response/routing inspector, audio-only model guards, and accessibility improvements), regression coverage, and Node.js/Undici security updates with deployment guidance. ([PR #18](https://github.com/tuxevil/tuxevil-rotator/pull/18), [PR #21](https://github.com/tuxevil/tuxevil-rotator/pull/21), [PR #28](https://github.com/tuxevil/tuxevil-rotator/pull/28), [PR #32](https://github.com/tuxevil/tuxevil-rotator/pull/32), [PR #38](https://github.com/tuxevil/tuxevil-rotator/pull/38), [PR #39](https://github.com/tuxevil/tuxevil-rotator/pull/39), [PR #40](https://github.com/tuxevil/tuxevil-rotator/pull/40), [PR #41](https://github.com/tuxevil/tuxevil-rotator/pull/41), [PR #46](https://github.com/tuxevil/tuxevil-rotator/pull/46))
- **[@josenicomaia](https://github.com/josenicomaia)** (José Nicodemos Maia Neto) — Modularized the compatibility layer architecture, added multimodal tool response support, fixed streaming pass-through for tool executions, and added PostgreSQL storage and weighted pool quota forecasting. ([PR #8](https://github.com/tuxevil/tuxevil-rotator/pull/8), [PR #9](https://github.com/tuxevil/tuxevil-rotator/pull/9), [PR #11](https://github.com/tuxevil/tuxevil-rotator/pull/11), [PR #13](https://github.com/tuxevil/tuxevil-rotator/pull/13), [PR #14](https://github.com/tuxevil/tuxevil-rotator/pull/14))
- **[@yashyadav711](https://github.com/yashyadav711)** (Yash) — Fixed Draft-2020-12 inline JSON-Schema union type mapping for Gemini tools support. ([PR #10](https://github.com/tuxevil/tuxevil-rotator/pull/10))
- **[@toRolex](https://github.com/toRolex)** (Rolex) — Added cached prompt-token extraction from Google Antigravity/Cloud Code usage and mapped it to OpenAI and Anthropic compatibility responses, with focused regression tests, plus transport-error retry recovery for single-account and exhausted-account pools. ([PR #34](https://github.com/tuxevil/tuxevil-rotator/pull/34), [PR #35](https://github.com/tuxevil/tuxevil-rotator/pull/35))
- **[@javargasm](https://github.com/javargasm)** (Jeisson Alexander Vargas Marroquin) — Queued multi-request Antigravity account pooling (5×5 concurrent streams), strict FIFO overflow queue, dashboard concurrency metrics, canonical project ID resolution, account-scoped dynamic Antigravity discovery and routing, dynamic catalog and quota-safety hardening, persistent dynamic model ownership and validated catalog snapshots across restarts, exact upstream variant preservation, snapshot-based request admission, 429 quota resilience with account-scoped retry, synchronous leasing, snapshot-based token refresh with generation validation, provider-scoped token publication, spend-logger memory leak fix, atomic PostgreSQL CTE daily spend aggregation with idempotent retries, virtual-key cache bounding, Anthropic tool-use compatibility layer (`tool_use`/`tool_result` content block conversion), JSON schema round-trip fixes, compat test suite expansion, model-scoped cooldowns, explicit Antigravity reset-duration parsing, idle pool normalization, RAW POLL deadline reconciliation, serialized per-account quota polling, Ollama kickstart routing for multi-provider accounts, and OpenAI-compatible audio transcription plus bidirectional live WebSocket streaming through the local Antigravity observer model, with PR #36 adding rotator-backed transcription, Language Server fallback, model-scope checks, and live timeout/control-frame hardening, plus Google AICode support (Phases 1–4), full Antigravity 2.37.0/2.38.0 parity, conversation guard, ToS-safe routing, `sticky-quota` sequential draining, dynamic quota groups/windows, proxy/streaming/telemetry hardening, and the `antigravity-agy` (`language_server` Connect-RPC) provider, `GET /v1/credits`, cross-OS binary installers, dashboard UX upgrades, 256-message overflow folding, unary keepalive timing, sticky pin preservation on account removal, active-window timer classification, independent weekly-reset AGY routing, switch cooldown guard, revoked OAuth detection, and AGY RPC/streaming resilience, switch-cooldown queue retry, and atomic interleaved tool-result folding. ([PR #3](https://github.com/tuxevil/tuxevil-rotator/pull/3), [PR #7](https://github.com/tuxevil/tuxevil-rotator/pull/7), [PR #22](https://github.com/tuxevil/tuxevil-rotator/pull/22), [PR #23](https://github.com/tuxevil/tuxevil-rotator/pull/23), [PR #24](https://github.com/tuxevil/tuxevil-rotator/pull/24), [PR #26](https://github.com/tuxevil/tuxevil-rotator/pull/26), [PR #29](https://github.com/tuxevil/tuxevil-rotator/pull/29), [PR #30](https://github.com/tuxevil/tuxevil-rotator/pull/30), [PR #31](https://github.com/tuxevil/tuxevil-rotator/pull/31), [PR #33](https://github.com/tuxevil/tuxevil-rotator/pull/33), [PR #36](https://github.com/tuxevil/tuxevil-rotator/pull/36), [PR #42](https://github.com/tuxevil/tuxevil-rotator/pull/42), [PR #54](https://github.com/tuxevil/tuxevil-rotator/pull/54), [PR #55](https://github.com/tuxevil/tuxevil-rotator/pull/55), [PR #56](https://github.com/tuxevil/tuxevil-rotator/pull/56), [PR #58](https://github.com/tuxevil/tuxevil-rotator/pull/58), [PR #59](https://github.com/tuxevil/tuxevil-rotator/pull/59), [PR #60](https://github.com/tuxevil/tuxevil-rotator/pull/60), [PR #61](https://github.com/tuxevil/tuxevil-rotator/pull/61), [PR #62](https://github.com/tuxevil/tuxevil-rotator/pull/62), [PR #63](https://github.com/tuxevil/tuxevil-rotator/pull/63))

## Development

```bash
npm run typecheck       # Type-check src/
npm run typecheck:test  # Type-check src/ + test/
npm test                # Run test suite
npm run check           # typecheck + test + lint (full gate)
```
