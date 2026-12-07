# How It Works

## Proxying

```
Agent 1 (Gemini Pro)  --->  localhost:51200  --->  Account A
Agent 2 (Claude)      --->  localhost:51200  --->  Account C
Agent 3 (Flash)       --->  localhost:51200  --->  Account A
                               (this proxy)          (per-model routing)
```

1. The agent sends a request to `localhost:51200` with a model name in the body
2. The proxy resolves the model to a quota key (e.g., `gemini-3.1-pro`)
3. The best available account for that specific model is selected
4. The `Authorization` header and `project` field are swapped with real credentials
5. The request is forwarded to the configured Antigravity endpoint
6. The SSE response streams back to the agent transparently

## Architecture

```mermaid
graph LR
    A[Your Agent] -->|OpenAI / Anthropic API| B[tuxevil-rotator]
    B -->|Smart Routing| C[Google Account 1]
    B -->|Smart Routing| D[Google Account 2]
    B -->|Smart Routing| E[Ollama Cloud Account 1]
    B -->|Smart Routing| F[Ollama Cloud Account 2]
    B -->|Smart Routing| G[Codex Account 1]
    B -->|Smart Routing| H[Codex Account 2]
    C --> I[Google Antigravity]
    D --> I
    E --> J[Ollama Cloud]
    F --> J
    G --> K[OpenAI Codex]
    H --> K

    subgraph Routing Engine
        L[Quota Monitor] --> B
        M[Health Scorer] --> B
        N[Token Bucket] --> B
        O[Circuit Breaker] --> B
    end
```

Each request is dispatched to one of three isolated provider pools based on the
destination model: Google Antigravity, Ollama Cloud, or the isolated OpenAI
Codex OAuth pool. A single email can carry credentials for any combination of
the three; the rotator picks the right credential at request time. There is no
cross-provider fallback — a Codex model never lands on a Google or Ollama
account and vice versa.

## Per-Model Account Selection

Each model maintains its own active account. When the proxy needs to rotate a model, it picks the next account using a priority system:

| Priority | Badge | Condition | Rationale |
|----------|-------|-----------|-----------|
| 1 (first) | `5h` | Short reset window is already active for this model | Drain short-window quota before it recharges |
| 2 | `7d` | Long reset window is already active for this model | Already ticking, so it is still worth using |
| 3 (last) | `fresh` | No active reset window is known for this model yet | Save untouched quota for later if other timed pools exist |

Within the same priority tier, the account with the most remaining quota for that model wins. If multiple accounts tie on priority and quota, rotation advances circularly from the current account so equal candidates share traffic instead of always favoring the first configured match.

**Timer meanings:**

- `fresh` — no future `resetTime` is currently reported for that model on that account. No active reset window is visible in quota polling yet. The dashboard labels this as `idle` and offers a **Start** button to open the window.
- `5h` — `resetTime` is less than 6 hours away.
- `7d` — `resetTime` is 6 hours or more away.

OpenAI Codex has one additional provider-specific rule: its usage endpoint can
return a roughly 30-day reset sentinel before a window has ever been started.
The rotator treats values above `29d 23h 55m` as `fresh`/`idle`, hides that
reset time, and makes the pool eligible for the Codex kickstart request. Once
the reported time is at or below that threshold, the timer is considered
started and is classified normally.

## Routing Policies

Six routing policies are available via `routingPolicy` in `accounts.json`:

| Policy | Primary Sort | Description |
|--------|-------------|-------------|
| `timer-first` (default) | Timer priority | Drain 5h windows first, then 7d, then fresh |
| `tier-first` | Account tier | Ultra > Pro > Plus > Free > Unknown |
| `quota-first` | Remaining quota % | Highest remaining quota wins |
| `hybrid` | Composite score | Weighted numeric score combining all factors |
| `sequential-quota` | Circular account order | Walk accounts in configured order, skipping cooldowns and zero-quota pools |
| `sticky-quota` | Preferred account | Keep the current account while it has quota; use a temporary fallback during cooldowns and return when it recovers |

The quota-aware policies do not rotate merely because `requestsPerRotation` was
reached. `sticky-quota` prefers the account already serving the model, while
`sequential-quota` advances to the next eligible account when the current one
cannot serve. A preferred account is discarded when its model quota reaches
zero; cooldowns, circuit breakers, concurrency limits, and transient provider
errors preserve the preference so routing can return to that account after it
recovers. Both policies use the same provider eligibility and quota pools for
Google Antigravity, Ollama Cloud, and the isolated OpenAI Codex pool.

The `hybrid` score formula:

```
score = (4 - timerPriority) × 35
      + quota × 0.7
      + (4 - tierRank) × 13.5
      + health × 25
      + tokenRatio × 20
      + max(0, 10 - distance)
```

## Health Scoring

Each account has a health score (0.0 to 1.0) recalculated on each routing decision:

```
healthScore = max(0, min(1,
  quotaAverage / 100
  - min(0.5, consecutiveErrors × 0.1)   // error penalty
  - 0.1 if any cooldowns active           // cooldown penalty
  - 1.0 if flagged / 0.75 if disabled    // availability penalty
))
```

The health score is used as a tiebreaker in all policies and as a weighted factor in `hybrid`. It is shown in each account's drawer on the dashboard, and the Overview's model rows expand to show every candidate's score and rejection reason.

## Provider Scopes

Each request is dispatched to exactly one provider pool based on the requested
model. The pools never share credentials or cooldowns, and a Codex model is
never served by an Antigravity or Ollama account (and vice versa):

| Pool | Provider id | Models | Quota keys | Project breaker | Provider-local cooldown |
|------|-------------|--------|------------|-----------------|-------------------------|
| Google Antigravity | `google-antigravity` | Gemini, Claude, gpt-oss variants | `claude`, `gemini` | Yes (`projectId` + model) | Yes (per-account) |
| Antigravity AGY | `antigravity-agy` | Models discovered via `language_server` `GetAvailableModels` | `agy:claude`, `agy:gemini` | Yes (`projectId` + model) | Yes (per-account) |
| Ollama Cloud | `ollama` | Ollama Cloud catalog from `/api/tags` | `monthly` | No (Ollama has no project concept) | Yes (per-account) |
| OpenAI Codex | `openai-codex` | GPT-6 (`gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`) and GPT-5.6 (`gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`; Sol may require a paid plan) | `openai-codex`, `openai-codex-spark` (when present) | **Disabled** — Codex has no `projectId` | Yes (per-account, 30 s–5 min from `Retry-After`) |

Antigravity AGY behaviour worth remembering:

- Executes requests locally through Antigravity's official `language_server` Connect-RPC loopback server (`StreamModelResponse` for plain text/thinking streams, unary `GetModelResponse` when `tools` or tool history are present) using isolated per-account `HOME` directories (`agy-profiles/<hash>/`) in default `file` mode (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`).
- Under `sticky-quota` and `sequential-quota`, scheduled bulk quota polls query only the currently active serving account (or next best pick / exhausted account past its reset deadline / account with in-flight requests) per pool (`agy:gemini`, `agy:claude`), avoiding spawning idle `language_server` workers for dormant standby accounts. See [Antigravity AGY integration](integrations/antigravity-agy.md).

Codex-specific behaviour worth remembering:

- A Codex account has its own health score, cooldown, and request-count counter.
  Failure on a Codex credential never affects Antigravity or Ollama state, and
  vice versa.
- The Codex adapter skips the project circuit breaker
  (`features.circuitBreakers: false`); the model circuit breaker and request-count
  rotation still apply.
- Quota polling hits `${CODEX_USAGE_URL}` (default
  `https://chatgpt.com/backend-api/wham/usage`) every `quotaPollIntervalMs`, with
  a 60 s cache, 250 ms throttle, and 8 s timeout.
- `401`/`403` set `reloginRequired: true` on the account so the operator is
  prompted to re-authenticate with `tuxevil-rotator login --provider openai-codex`.
- Persisted Responses (`POST /v1/responses`) survive restarts via
  `<configDir>/responses.json`.

## Rotation Triggers

Three mechanisms trigger rotation, scoped to the specific model:

1. **Quota-based** (primary) — Polls each provider's quota API on its own cadence (Google Antigravity and Ollama every 5 minutes by default; Codex `${CODEX_USAGE_URL}` with a 60 s cache; Antigravity AGY via `language_server` `RetrieveUserQuotaSummary`, scoped to active serving accounts under `sticky-quota`/`sequential-quota`). When a model's remaining quota drops by `rotateOnQuotaDrop` percentage points (default: 20%), that model rotates to the next eligible account in the same provider pool. Other models stay on their current accounts. Codex has its own quota keys (`openai-codex` and `openai-codex-spark`); Ollama tracks `monthly`; Google Antigravity tracks `claude` and `gemini`; Antigravity AGY tracks `agy:claude` and `agy:gemini`.

2. **Request-count** (fallback) — Before forwarding a request, the rotator checks how many requests the current account has already served for that specific model and rotates once it reaches `requestsPerRotation` (default: 5). Per-model counters are persisted so restarts do not reset the threshold. By default this fallback is only used when quota data for that model is still unknown; set `useRequestCountRotationWhenQuotaUnknownOnly` to `false` to keep request-count rotation active even when quota telemetry exists.

3. **429 containment** (reactive) — On provider rate limit, the account is marked exhausted with a parsed retry cooldown and the current request stops. Repeated unique-account 429s trip the Antigravity project/model and model-wide circuit breakers so retries cannot burn through that pool. Codex skips the project circuit breaker (it has no `projectId`) but still participates in the model-wide breaker; Ollama has no project breaker either. Provider-local cooldowns never spill across pools.

## Fresh Windows

The quota polling API only exposes one visible `quotaInfo` block per model. If a model has no visible `resetTime`, the rotator classifies it as `fresh` internally and the dashboard shows it as `idle`.

Operationally, `idle` means:
- no timer window is currently visible for that model in quota polling
- starting that account may open a new quota window
- because the provider does not expose all parallel buckets explicitly, the rotator cannot guarantee ahead of time whether that new visible window will behave like a short `5h` opportunity or a longer `7d` runway

For that reason, the rotator has two operator controls:
- a **global fresh-window toggle** (**Allow fresh windows** on the dashboard). It is on by default; turning it off blocks opening new `idle` windows, and the setting survives restarts
- a **per-account override** that allows specific accounts to ignore the global block

When fresh-window starts are blocked:
- visible `5h` timers still have highest priority
- visible `7d` timers are still used normally
- `idle` accounts are held back unless you explicitly enable their per-account override

## Account Protection

The proxy detects blocked/suspended accounts at three levels:

1. **Quota API check** (initial poll + every poll) — If the quota API returns `401` or `403`, the account is immediately flagged.

2. **API 401** (on request) — If the upstream endpoint rejects the token with `401 UNAUTHENTICATED`, the account is flagged.

3. **API 403** (on request) — If the response body contains enforcement keywords such as `infring`, `suspend`, `abus`, `terminat`, `violat`, `banned`, `policy`, `forbidden`, or `verif`, the account is flagged.

Flagged accounts are **immediately excluded** from all model routing. If the reason looks serious enough (ToS, abuse, infringement, suspension, or ban language), the rotator also enables a global **protective pause** that stops all routing for `protectivePauseMs` (default: 6 hours). The dashboard marks the account **Quarantined** and lists it under **Needs you** on the Overview with the error message, what to do about it, and a **Restore** action for when the provider-side block is resolved.

## Conversation Guard

To avoid replaying an in-progress multi-turn conversation onto a different Google account after a quota or capacity failure, the proxy can link conversations (4+ user/assistant turns) to the account that served them.

The guard has three modes, selected with `TUXEVIL_ROTATOR_CONVERSATION_GUARD` (the legacy `PI_ROTATOR_` prefix also works):

| Value | Behavior |
| --- | --- |
| unset / `advisory` (default) | Never fails a request. Ordinary rotation serves the next turn on the newly selected account; a stale link is logged and forgotten. |
| `strict` | Pins a conversation on every successful turn. A linked conversation admitted on another account, or a `RESOURCE_EXHAUSTED` 429, returns `409` with `error.code = "compact_session_required"` (and no `Retry-After`) so the client compacts and starts a fresh history before continuing. |
| `off` | Disables link tracking entirely. |

Advisory mode exists because most clients do not compact on a `409`: returning it after an ordinary rotation made long conversations look permanently broken. Use `strict` only with clients that implement the `compact_session_required` contract.

The conversation fingerprint combines:

- The routed model and the hash of the tool definitions
- The first four user/assistant turns (`CONVERSATION_FINGERPRINT_TURNS = 4`, ignoring system prompts)
- An explicit stable session/conversation identifier when available: headers `X-Session-Id`, `X-Session-Affinity`, `X-Conversation-Id`, or `session_id`; body fields `metadata.session_id`, `metadata.conversation_id`, `prompt_cache_key`, `session_id`, or `conversation_id`. Caller identity (`metadata.user_id`, `user`, and the virtual API key scope) only namespaces that explicit identifier; it never distinguishes sessions, because one caller can run concurrent conversations.

Compacting a session changes its opening turns (or drops the turn count below four), producing a new fingerprint so another account can serve it even if the client reuses the same session identifier. Links persist for 24 hours, are capped at 1000 entries, and are forgotten when the linked account is removed from the configuration. Links written by releases before 4.8.1 are discarded on load.

**Tradeoff when no explicit session identifier is available:** `metadata.user_id`, `user`, and virtual API key scope identify callers, not sessions, so two independent sessions from the same caller (or from different callers) fall back to the same content-based fingerprint when both start with the exact same model, tool set, and first four turns. Once one is linked to an account, the other may receive `409 compact_session_required` until the link expires (24 hours) or the session compacts. Clients running concurrent or repeated sessions with identical opening turns should send an explicit stable identifier such as `X-Session-Id`, `metadata.session_id`, or `prompt_cache_key`.

## Circuit Breakers

- **Project circuit breaker** — Pauses a `projectId`+model combination after N unique accounts get 429'd within a rolling window. Prevents cascade-burning sibling accounts on the same project.
- **Model circuit breaker** — Pauses a model globally after N unique accounts across all projects get 429'd. Last-resort safety net.

## Daily Safety Budgets

| Threshold | Default | Effect |
|-----------|---------|--------|
| `dailyAccountSlowRequests` | 250 | Adds 8-25s jitter to each request for that account |
| `dailyAccountStopRequests` | 350 | Stops routing to that account until next UTC day |
| `dailyProjectSlowRequests` | 900 | Adds jitter to all accounts on that project |
| `dailyProjectStopRequests` | 1200 | Stops routing to all accounts on that project until next UTC day |

## Cooldown Management

- Generic rate-limit cooldowns are capped at **30 minutes** max
- Explicit reset durations reported by Antigravity `RESOURCE_EXHAUSTED` responses are honored in full; the generic 30-minute cap does not truncate them
- Stale generic cooldowns from previous sessions are capped on startup, while persisted Antigravity Claude/Gemini reset deadlines are preserved
- When every non-flagged account is cooling down, the routing state becomes `cooldown_wait`
- The dashboard's Overview shows the routing state (**Waiting for cooldowns**), a countdown to the next retry window, and how many accounts are cooling down; the Accounts page's **Cooling down** filter lists them
- Quota-based rotation only triggers if a healthy account is available; the proxy won't rotate away from a working account if there's no better alternative

## Error Handling

| Response | Behavior |
|----------|----------|
| `429` | Account marked exhausted with cooldown; request returns `429`/`Retry-After` to force client backoff |
| `401` | Account flagged and excluded from routing |
| `403` with enforcement keywords | Account flagged; may trigger protective pause |
| `503` | Returned to agent when all healthy accounts are cooling down, busy, flagged, or disabled |
| `5xx` other | Account error counter incremented; rotates to next |
