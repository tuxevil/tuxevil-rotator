// Account types and configuration

import { rotatorEnv } from "./env.js";
import type { ExhaustionPrediction } from "./providers/ollama/prediction.js";

export type AccountType = "pro" | "free";
export type AccountTier =
  | "ultra"
  | "pro"
  | "plus"
  | "free"
  | "unknown"
  | "max"
  | "team";
export type RoutingPolicy =
  | "timer-first"
  | "tier-first"
  | "quota-first"
  | "hybrid"
  | "sequential-quota"
  | "sticky-quota";

export type RoutingRejectionReason =
  | "disabled"
  | "flagged"
  | "provider-ineligible"
  | "account-concurrency"
  | "project-concurrency"
  | "cooldown"
  | "fresh-window-blocked"
  | "quota-zero"
  | "project-breaker"
  | "model-breaker"
  | "daily-account-stop"
  | "daily-project-stop"
  | "token-bucket-empty";

/**
 * One set of credentials for a single provider, owned by an account.
 * The account (email) is the parent entity; it may hold credentials for
 * multiple providers (e.g. the same human with a Google Antigravity token
 * and an Ollama Cloud API key).
 */
export interface ProviderCredential {
  /** Provider id: "google-antigravity", "ollama", or "openai-codex". */
  provider: string;
  /** Ollama Cloud: static API key (never expires). */
  apiKey?: string;
  /** Google Antigravity: OAuth refresh token. */
  refreshToken?: string;
  /** Google Antigravity: Cloud project id. */
  projectId?: string;
  /** Codex/ChatGPT workspace or account id from the OAuth identity claim. */
  providerAccountId?: string;
  // How the projectId was obtained.
  projectSource?: "google" | "manual";
  /** Optional HTTP(S) or SOCKS5 egress proxy for this provider credential. */
  proxyUrl?: string;
}

export interface AccountConfig {
  email: string;
  /**
   * Per-provider credentials. The account (email) is the parent entity and
   * may hold credentials for several providers.
   *
   * Legacy configs (pre-2.8) used flat fields instead: `provider`,
   * `apiKey` (Ollama) and `refreshToken`/`projectId` (Google). Those shapes
   * are still accepted on read and normalized into `credentials` by
   * normalizeAccountConfig().
   */
  credentials?: ProviderCredential[];
  /**
   * @deprecated legacy flat provider id ("google-antigravity" default).
   * Migrated into `credentials` on read; kept for back-compat.
   */
  provider?: string;
  /** @deprecated legacy Ollama Cloud API key, migrated into credentials. */
  apiKey?: string;
  /** @deprecated legacy Google Antigravity OAuth refresh token. */
  refreshToken?: string;
  /** @deprecated legacy Google Antigravity Cloud project id. */
  projectId?: string;
  /** @deprecated legacy Codex refresh token, migrated into credentials. */
  codexRefreshToken?: string;
  /** @deprecated legacy Codex account id, migrated into credentials. */
  codexAccountId?: string;
  /** @deprecated migrated into credentials. */
  projectSource?: "google" | "manual";
  /** @deprecated use credentials[].proxyUrl for provider-scoped routing. */
  proxyUrl?: string;
  label?: string;
  // Optional - pro/free is detected dynamically from quota API reset times
  type?: AccountType;
  tier?: AccountTier;
  familyManager?: boolean;
}

export interface Config {
  /** Log informational account/model policy comparisons without enforcing them. */
  modelAccessShadow?: boolean;
  accounts: AccountConfig[];
  requestsPerRotation: number;
  proxyPort: number;
  bindHost?: string;
  routingPolicy?: RoutingPolicy;
  // Rotate when a model's quota drops by this many percentage points (0 = disabled, use request count)
  rotateOnQuotaDrop: number;
  // How often to poll quota (ms). Default: 5min
  quotaPollIntervalMs: number;
  // Hard cap on parallel requests per account across model pools. Default is 5.
  maxConcurrentRequestsPerAccount?: number;
  // Hard cap on parallel requests per projectId/model. Default is 5.
  maxConcurrentRequestsPerProjectModel?: number;
  // Global delay in ms added to every request to slow down traffic and avoid rate limits.
  globalRequestDelayMs?: number;
  // Minimum wait in ms between the previous account's last activity and switching to a different account on the same provider.
  accountSwitchCooldownMs?: number;
  // Pause projectId/model when several accounts hit provider 429 in a short window. Defaults: 3 hits / 10min / 60min pause.
  projectCircuitBreaker429Threshold?: number;
  projectCircuitBreakerWindowMs?: number;
  projectCircuitBreakerCooldownMs?: number;
  // Pause a model globally when several unique accounts hit provider 429 in a short window. Defaults: 3 hits / same window / 6h pause.
  modelCircuitBreaker429Threshold?: number;
  modelCircuitBreakerCooldownMs?: number;
  // Daily safety budgets. Defaults: account slow 250, account stop 350, project slow 900, project stop 1200.
  dailyAccountSlowRequests?: number;
  dailyAccountStopRequests?: number;
  dailyProjectSlowRequests?: number;
  dailyProjectStopRequests?: number;
  // Add small delay before upstream call when an account/project is in slow mode. Default: 8-25s.
  slowModeJitterMinMs?: number;
  slowModeJitterMaxMs?: number;
  // Pause all routing after a serious provider flag. Default: 6h.
  protectivePauseMs?: number;
  // Use request-count rotation only before quota data is available. Default: true.
  useRequestCountRotationWhenQuotaUnknownOnly?: boolean;
  tokenBucketEnabled?: boolean;
  tokenBucketMaxTokens?: number;
  tokenBucketRefillPerMinute?: number;
  tokenBucketInitialTokens?: number;
  // Deduplicate in-flight / short-window identical requests to prevent duplicate upstream calls.
  idempotencyEnabled?: boolean;
  idempotencyWindowMs?: number;
  // Retry upstream failures before any response bytes reach the client. Default: 2.
  streamRecoveryMaxRetries?: number;
  // Idle interval before writing an SSE `: ping` comment on streaming responses. Default: 15s, 0 disables.
  sseKeepaliveIntervalMs?: number;
  // Antigravity single-account / non-rotating retry overrides (defaults match
  // Antigravity defaultConversationalCascadeConfig: 8 retries, 4s -> 240s, 0.4 jitter).
  antigravityApiRetry?: {
    enabled?: boolean;
    maxRetries?: number;
    initialSleepDurationMs?: number;
    maxSleepDurationMs?: number;
    exponentialMultiplier?: number;
    jitterRange?: number;
    maxServerRetryDelayMs?: number;
  };
  // Prompt compression mode ("off" | "lite" | "rtk" | "rtk+lite").
  compressionMode?: "off" | "lite" | "rtk" | "rtk+lite";
  // Partially override per-model specs used by the compat layer. Keys are model id
  // substrings matched case-insensitively; omitted fields inherit effective defaults.
  modelSpecs?: Record<string, ModelSpecConfig>;
  // Override model-id aliases used to translate the operator-facing name
  // (e.g. "gemini-3.1-pro-high") to the upstream Antigravity name
  // (e.g. "gemini-pro-agent"). When set, replaces the bundled defaults.
  modelAliases?: Record<string, string>;
  // Config-driven alias routing based on reasoning_effort.
  // Absent, null, or empty object = disabled.
  effortRouting?: Record<string, EffortRoutingRule> | null;
  /** Optional semantic model routing through TypeSafe Jev. */
  typesafeRouting?: TypeSafeRoutingConfig;
  // Dashboard Models page. Provider priority for model ids more than one
  // provider lists; unlisted providers follow in the default order.
  providerOrder?: string[];
  // Providers turned off: their accounts stay signed in but get no traffic.
  disabledProviders?: string[];
  // "<provider>/<model>" entries turned off, e.g. "ollama/gpt-oss:20b".
  disabledModels?: string[];
  // When false, models a provider adds later stay off until turned on. Default: true.
  autoEnableNewModels?: boolean;
  // "<provider>/<model>" entries already decided while autoEnableNewModels is false.
  reviewedModels?: string[];
}

export interface TypeSafeRoutingConfig {
  /** Classify effort then select operationally from explicit pools; default model-choice. */
  selectionPolicy?: "model-choice" | "effort-pools";
  /** Restrict all selections, including fallback and affinity, to the union of configured pools. */
  restrictToEffortPools?: boolean;
  effortPools?: Partial<Record<"low" | "medium" | "high" | "max", string[]>>;
  /** Reuse a valid model for tool continuations with metadata.session_id. */
  sessionAffinity?: boolean;
  /** Once per pinned task, seek a reasoning model after three consecutive tool errors. */
  stallEscalation?: boolean;
  /** Absolute pin lifetime, seconds; default 1800, maximum 86400. */
  sessionAffinityTtlSeconds?: number;
  /** Explicit opt-in. When omitted, a configured apiKey enables the feature. */
  enabled?: boolean;
  /** TypeSafe API key. Persisted encrypted by the settings layer. */
  apiKey?: string;
  /** Jev model alias. Defaults to the provider's stable latest alias. */
  model?: string;
  /** Optional API root override for self-hosted/test environments. */
  baseURL?: string;
  /** Per-attempt timeout for the routing decision. */
  timeoutMs?: number;
  /** Minimum accepted Jev confidence before deterministic fallback. */
  minConfidence?: number;
  /** Ask Jev for a recommendation but continue serving the deterministic route. */
  shadowMode?: boolean;
  /** Maximum candidate models sent to Jev per request. */
  maxCandidates?: number;
  /** Maximum diverse candidate models included in Jev's final decision. */
  shortlistSize?: number;
  /** Maximum prompt excerpt characters sent to Jev. */
  maxExcerptChars?: number;
}

export interface EffortRoutingRule {
  /** Effort key used when the request carries no recognizable effort. Defaults to "medium". */
  defaultEffort?: string;
  targets: Record<string, string>;
}

export const DEFAULT_QUOTA_POLL_INTERVAL_MS = 300_000;
export const MIN_QUOTA_POLL_INTERVAL_MS = 60_000;
export const MAX_QUOTA_POLL_INTERVAL_MS = 24 * 60 * 60 * 1000;

// ── Default model-id aliases ─────────────────────────────────────────
// Translates operator-facing model names to Antigravity upstream names.
// When the provider adds a new model, this is the only place that needs
// updating. Operators can override via Config.modelAliases in accounts.json.
const DEFAULT_MODEL_ALIASES: Record<string, string> = {
  "gemini-3.1-pro-high": "gemini-pro-agent",
  "gpt-oss-120b": "gpt-oss-120b-medium",
  "whisper-1": "gemini-3.8-flash-low",
};
let modelAliasesOverride: Record<string, string> | null = null;
type StoredEffortRoutingRule = {
  defaultEffort: string;
  targets: Record<string, string>;
};
type EffortRoutingModelKind = "alias" | "target";

let effortRoutingOverride: Record<string, StoredEffortRoutingRule> | null = null;

/**
 * Replace the bundled model-alias table with operator-provided overrides.
 * Pass `null` to restore the defaults. Called once at startup from
 * index.ts via `setModelAliasesOverride(config.modelAliases ?? null)`.
 *
 * @param aliases Map of operator-facing model name to upstream model name,
 *                or null to restore defaults.
 */
export function setModelAliasesOverride(
  aliases: Record<string, string> | null,
): void {
  modelAliasesOverride =
    aliases && Object.keys(aliases).length > 0 ? aliases : null;
}

export function setEffortRoutingOverride(
  rules: Record<string, EffortRoutingRule> | null | undefined,
): void {
  if (!rules || Object.keys(rules).length === 0) {
    effortRoutingOverride = null;
    return;
  }
  const normalized = Object.create(null) as Record<
    string,
    StoredEffortRoutingRule
  >;
  for (const [rawAlias, rule] of Object.entries(rules)) {
    const alias = rawAlias.trim().toLowerCase();
    const defaultEffort = rule.defaultEffort?.trim().toLowerCase() || "medium";
    const targets = Object.create(null) as Record<string, string>;
    for (const [effortKey, targetValue] of Object.entries(rule.targets ?? {})) {
      targets[effortKey.trim().toLowerCase()] =
        typeof targetValue === "string" ? targetValue.trim() : targetValue;
    }
    normalized[alias] = {
      defaultEffort,
      targets,
    };
  }
  effortRoutingOverride = normalized;
}

export function getEffortRouting(): Record<string, StoredEffortRoutingRule> | null {
  return effortRoutingOverride;
}

export function getEffortRoutingRule(
  requestedModel: string,
): StoredEffortRoutingRule | undefined {
  const rules = effortRoutingOverride;
  if (!rules) return undefined;
  const alias = requestedModel.trim().toLowerCase();
  return Object.hasOwn(rules, alias) ? rules[alias] : undefined;
}

export function classifyEffortRoutingModel(
  model: string,
): EffortRoutingModelKind | null {
  const rules = effortRoutingOverride;
  if (!rules) return null;
  const normalizedModel = model.trim().toLowerCase();
  if (Object.hasOwn(rules, normalizedModel)) return "alias";
  for (const rule of Object.values(rules)) {
    if (
      Object.values(rule.targets).some(
        (target) => target.toLowerCase() === normalizedModel,
      )
    ) {
      return "target";
    }
  }
  return null;
}

function getActiveModelAliases(): Record<string, string> {
  return modelAliasesOverride ?? DEFAULT_MODEL_ALIASES;
}

// Antigravity.app 2.37.0 codeassistclient.init: names its own UI uses that
// Google serves under another model id. The CCPA map is applied before every
// streamGenerateContent; the orchestrator/worker map backs the synthetic
// models from synthesizeOrchestratorModels.
const ANTIGRAVITY_WIRE_MODEL_REWRITES: Record<string, string> = {
  "gemini-2.5-pro-windsurf": "gemini-2.5-pro",
  "claude-sonnet-4@20250514": "claude-sonnet-4",
  "claude-sonnet-4-5@20250929": "claude-sonnet-4-5",
  "gemini-pro-orchestrator": "gemini-4-carbon-high",
  "gemini-flash-worker-agy": "gemini-4-hydrogen-high",
};

/** Upstream model id Antigravity.app puts on the wire for `model`. */
export function antigravityWireModel(model: string): string {
  return ANTIGRAVITY_WIRE_MODEL_REWRITES[model.trim().toLowerCase()] ?? model;
}

/**
 * Translate a model name to its upstream equivalent. Exact-match lookup
 * (case-insensitive). Returns the original model if no alias is configured.
 */
export function applyModelAlias(model: string): string {
  const aliases = getActiveModelAliases();
  if (Object.hasOwn(aliases, model)) return aliases[model];
  const lower = model.toLowerCase();
  for (const [from, to] of Object.entries(aliases)) {
    if (from.toLowerCase() === lower) return to;
  }
  return model;
}

// Quota API response from Google
export interface GoogleQuotaResponse {
  models: Record<
    string,
    {
      quotaInfo?: {
        remainingFraction?: number;
        resetTime?: string;
      };
      displayName?: string;
      maxTokens?: number;
      maxOutputTokens?: number;
      thinkingBudget?: number;
      minThinkingBudget?: number;
      thinkingLevel?: string | number;
      supportsThinking?: boolean;
      supportsAdaptiveThinking?: boolean;
      supportsImages?: boolean;
      supportsVideo?: boolean;
    }
  >;
  defaultAgentModelId?: string;
  tieredModelIds?: Record<string, string[]>;
}

// Per-model thinking/output spec used by the compat layer.
// Operators can override defaults via the `modelSpecs` field in accounts.json.
export interface ModelSpecConfig {
  maxOutputTokens?: number;
  thinkingBudget?: number; // -1 = adaptive (model decides), >=0 = fixed
  minThinkingBudget?: number;
  thinkingLevel?: string | number;
  isThinking?: boolean;
  contextWindow?: number;
}

// Per-model quota info for an account
/** Observability only: never an input to routing policy. Missing means unknown. */
export interface QuotaObservation {
  observedAt: number;
  percentageSource: "reported" | "derived" | "estimated" | "unknown";
  remainingPercent: number | null;
  resetSource: "reported" | "estimated" | "unknown";
  resetAt: string | null;
  catalogAccessible?: boolean;
}

export interface QuotaWindow {
  /** Upstream bucket id (e.g. "gemini-weekly", "gemini-5h", "gemini-argon-wtu-weekly"). */
  id: string;
  /** Upstream window identifier (e.g. "weekly", "5h", "daily", "2h", "monthly"). */
  window: string;
  /** Human-readable window label from upstream or normalized dynamically. */
  label: string;
  percentRemaining: number;
  resetTime: string | null;
  /** Nominal duration in milliseconds used for ordering and timer priority. */
  durationMs?: number;
  /** True when the window has started / is actively consuming or exhausted. */
  active: boolean;
  description?: string;
  disabled?: boolean;
}

export interface GoogleQuotaSummaryBucket {
  bucketId?: string;
  displayName?: string;
  description?: string;
  window?: string;
  remainingFraction?: number;
  remainingAmount?: string | number;
  disabled?: boolean;
  resetTime?: string;
}

export interface GoogleQuotaSummaryGroup {
  displayName?: string;
  description?: string;
  buckets?: GoogleQuotaSummaryBucket[];
}

export interface GoogleQuotaSummaryResponse {
  buckets?: GoogleQuotaSummaryBucket[];
  groups?: GoogleQuotaSummaryGroup[];
  description?: string;
}

export interface ModelQuota {
  observation?: QuotaObservation;
  modelKey: string;
  displayName: string;
  /** Owner of this quota pool when the account has several providers. */
  providerId?: string;
  /** Individual active/reported time windows for this quota group (e.g. weekly, 5h, daily). */
  windows?: QuotaWindow[];
  /** Group description reported by upstream (e.g. models in this group or plan note). */
  groupDescription?: string;
  percentRemaining: number;
  /** Raw usage fraction (0..1) when the provider reports one (Ollama). */
  usageRaw?: number;
  /** Included monthly credits and optional prepaid credits reported by Ollama. */
  credits?: { balanceUsd: number; allowanceUsd: number; purchasedUsd: number };
  resetTime: string | null;
  // Timer classification based on the provider window (supports dynamic windows).
  timerType: "fresh" | "5h" | "7d" | "monthly" | (string & {});
}

/**
 * Image-generation-only models (Nano Banana, Imagen, Gemini `*-image`).
 * Their upstream quota/rate limits are separate from text models: a
 * Nano Banana `429 RESOURCE_EXHAUSTED` carrying a multi-day weekly retry
 * must not drain the shared Gemini text pool.
 */
export function isImageGenerationModel(model: string): boolean {
  const tail =
    model.trim().toLowerCase().replace(/^models\//i, "").split("/").pop() ?? "";
  if (!tail) return false;
  if (
    /(?:^|[-_/])(?:nano-banana|imagen|imagine|image-gen|image-generation)(?:$|[-_/0-9])/.test(
      tail,
    )
  ) {
    return true;
  }
  return /(?:^|[-_])image(?:$|[-_])/.test(tail);
}

/** Quota pool key scoped to image-generation models (see above). */
export const IMAGE_QUOTA_POOL_KEY = "gemini-image";

// Model key mapping for the quota API. One entry per family: all Claude
// variants (and gpt-oss) share one bucket, all Gemini text variants share
// one, and image-generation models get their own bucket.
export const QUOTA_MODEL_KEYS: Record<
  string,
  { key: string; display: string }
> = {
  claude: {
    key: "claude",
    display: "Claude",
  },
  gemini: {
    key: "gemini",
    display: "Gemini",
  },
  "gemini-image": {
    key: IMAGE_QUOTA_POOL_KEY,
    display: "Gemini Image",
  },
};

// Map request model names to quota model keys (family buckets).
export function resolveQuotaModelKey(requestModel: string): string | null {
  const lower = requestModel.toLowerCase();
  if (
    lower === "big-pickle" ||
    lower.endsWith("-free")
  ) {
    return "opencode-zen";
  }
  // Claude family: every Claude variant and gpt-oss share one bucket.
  if (
    lower.includes("claude") ||
    lower.includes("gpt-oss")
  ) {
    return "claude";
  }
  // Image-generation models get their own bucket so their (weekly) quota
  // exhaustion cannot drain the Gemini text pool.
  if (isImageGenerationModel(lower)) {
    return IMAGE_QUOTA_POOL_KEY;
  }
  // Gemini family: every Gemini text variant shares one bucket.
  if (lower.includes("gemini")) {
    return "gemini";
  }
  return null;
}

/**
 * Resolves the precise model name for metrics/savings/latency/logs.
 * Unlike resolveQuotaModelKey, this preserves the distinction between:
 * - gemini-3.1-pro-low vs gemini-3.1-pro-high (same quota pool, different display)
 * - claude-sonnet-4-6 vs claude-opus-4-6-thinking (different pricing)
 */
export function resolveDisplayModelKey(
  requestModel: string,
  effectiveModel?: string,
): string {
  if (
    effectiveModel &&
    effectiveModel !== requestModel &&
    getEffortRoutingRule(requestModel)
  ) {
    return resolveDisplayModelKey(effectiveModel);
  }
  const lower = requestModel.toLowerCase();
  // Explicit agent and gpt-oss overrides
  if (lower.includes("gemini-3-flash-agent")) return "gemini-3-flash";
  if (lower.includes("gpt-oss-120b")) return "gpt-oss-120b-medium";

  // Claude — distinguish sonnet vs opus
  if (lower.includes("claude")) {
    if (lower.includes("sonnet")) return "claude-sonnet-4-6";
    if (lower.includes("opus")) return "claude-opus-4-6-thinking";
    return "claude-opus-4-6-thinking"; // fallback
  }
  // Gemini Pro — distinguish low vs high
  if (lower.includes("gemini") && lower.includes("pro")) {
    if (lower.includes("-low")) return "gemini-3.1-pro-low";
    if (lower.includes("-high")) return "gemini-3.1-pro-high";
    return "gemini-3.1-pro"; // unspecified variant
  }
  // Gemini 4 Argon
  if (
    lower.includes("gemini") &&
    lower.includes("4") &&
    lower.includes("argon")
  ) {
    if (lower.includes("-low")) return "gemini-4-argon-low";
    if (lower.includes("-medium")) return "gemini-4-argon-medium";
    if (lower.includes("-high")) return "gemini-4-argon-high";
    return "gemini-4-argon";
  }
  // Gemini 3.8 Flash — Antigravity exposes separate reasoning-level ids.
  if (
    lower.includes("gemini") &&
    lower.includes("3.8") &&
    lower.includes("flash")
  ) {
    if (lower.includes("-low")) return "gemini-3.8-flash-low";
    if (lower.includes("-medium")) return "gemini-3.8-flash-medium";
    if (lower.includes("-high")) return "gemini-3.8-flash-high";
  }
  // Gemini 3.6 Flash — distinguish variants
  if (
    lower.includes("gemini") &&
    lower.includes("3.6") &&
    lower.includes("flash")
  ) {
    if (lower.includes("-low")) return "gemini-3.6-flash-low";
    if (lower.includes("-medium")) return "gemini-3.6-flash-medium";
    if (lower.includes("-tiered")) return "gemini-3.6-flash-tiered";
    if (lower.includes("-high")) return "gemini-3.6-flash-high";
    return "gemini-3.6-flash-high"; // unspecified variant
  }
  // Gemini 3.7 Flash — only the tiered variant exists. Unsupported
  // virtual variants (low/medium/high) intentionally fall through to the
  // generic Flash fallback below instead of resolving as supported models.
  if (
    lower.includes("gemini") &&
    lower.includes("3.7") &&
    lower.includes("flash") &&
    lower.includes("-tiered")
  ) {
    return "gemini-3.7-flash-tiered";
  }
  // Gemini 3.5 Flash Lite is its own model, not a Gemini 3 Flash variant.
  if (lower.includes("gemini") && lower.includes("3.5") && lower.includes("flash-lite")) {
    return "gemini-3.5-flash-lite";
  }
  // Flash
  if (lower.includes("gemini") && lower.includes("flash"))
    return "gemini-3-flash";
  // Fallback: return as-is cleaned up
  return requestModel;
}

export interface AntigravitySanction {
  operation:
    | "generation" | "kickstart" | "benchmark" | "access-probe"
    | "loadCodeAssist" | "listExperiments" | "onboardUser" | "countTokens"
    | "fetchAvailableModels" | "retrieveUserQuota" | "retrieveUserQuotaSummary"
    | "fetchQuotaStatus" | "fetchAdminControls" | "fetchUserInfo"
    | "writeTrajectoryAcls";
  httpStatus: 403;
  googleStatus?: "PERMISSION_DENIED";
  googleReason?: string;
}

/**
 * Provider-triggered quarantine, scoped to the provider that flagged the
 * account (e.g. an Antigravity Terms of Service suspension). Persisted and
 * only lifted by an explicit operator restore — re-authentication does not
 * clear it. Sibling providers on the same account (Codex, Ollama, …) keep
 * serving; contrast with the account-wide `flagged` operator quarantine.
 */
export interface ProviderQuarantine {
  reason: string;
  quarantinedAt: number;
  sanction?: AntigravitySanction;
}

// Runtime state for a single account
export interface AccountRuntime {
  config: AccountConfig;
  accessToken: string | null;
  tokenExpires: number;
  /** Provider-scoped access tokens. Legacy Google/Ollama state still uses the fields above. */
  providerTokens?: Record<
    string,
    { accessToken: string | null; tokenExpires: number }
  >;
  /** Granted OAuth scopes observed on the latest Google token refresh. */
  tokenScopes?: string[];
  /** Cached Google AICode eligibility & experiment check per credential generation. */
  aicodeEligibility?: {
    credentialGeneration: string;
    checkedAt: number;
    loadCheckedAt?: number;
    experimentsCheckedAt?: number;
    personalConsumer: boolean | null;
    useAicodeMendel: boolean | null;
    /** `enable-inference-traffic-migration`: gates AICode generation in Antigravity.app. */
    inferenceTrafficMigration?: boolean | null;
    /** `dark-launch-aicode-quota-status`: shadow fetchQuotaStatus next to CCPA quota. */
    darkLaunchAicodeQuotaStatus?: boolean | null;
    /** `generic-system-prompt`: selects the Antigravity identity prompt variant. */
    genericSystemPrompt?: boolean | null;
    /** `gzip-request-min-bytes`: gzip inference bodies at/above this size; 0 = off. */
    gzipRequestMinBytes?: number | null;
    /** `shadow-call-aicode-mendel`: triggers GET v1alpha:fetchConfig shadow eval. */
    shadowCallAicodeMendel?: boolean | null;
    /** `apply-trajectory-acls`: enables POST v1internal:writeTrajectoryAcls before generation. */
    applyTrajectoryAcls?: boolean | null;
    /** `enable-clearcut-upload-gzip`: gzip Clearcut batches when large. */
    enableClearcutUploadGzip?: boolean | null;
    /** `enforce-telemetry-disabled`: suppresses Clearcut uploads. */
    enforceTelemetryDisabled?: boolean | null;
    experimentIds?: number[];
    userTierId?: string | null;
  };
  /** Cached agy CLI session state (userinfo, admin controls, region/settings). */
  agySession?: {
    credentialGeneration: string;
    checkedAt: number;
    userInfoCheckedAt?: number;
    userInfo?: { id?: string; email?: string };
    regionCode?: string;
    userSettings?: {
      telemetryEnabled?: boolean;
      userDataCollectionForceDisabled?: boolean;
      consumerTermsAccepted?: boolean;
      gcpTermsAccepted?: boolean;
    };
    disableTelemetry?: boolean;
    startupTelemetrySent?: boolean;
  };
  /** Cached Google AICode runtime discovery (fetchConfig/fetchLicenses/cooldown). */
  aicodeState?: {
    credentialGeneration: string;
    scopeCooldownUntil?: number;
    config?: {
      credentialGeneration: string;
      fetchedAt: number;
      experiencesByLowerName: Record<string, string>;
      experienceNames: string[];
      experienceMetaByLowerName?: Record<
        string,
        { modelId?: string; displayName?: string }
      >;
      useAicodeMendel: boolean | null;
      inferenceTrafficMigration?: boolean | null;
    };
    licenses?: {
      credentialGeneration: string;
      fetchedAt: number;
      userTier: string | null;
      tierDisplayName: string | null;
    };
  };
  /** Provider-local auth failures/cooldowns; Google/Ollama remain routable. */
  invalidProviders?: Record<string, string>;
  /** Provider-scoped quarantines from the provider itself; siblings stay routable. */
  quarantinedProviders?: Record<string, ProviderQuarantine>;
  providerCooldowns?: Record<string, number>;
  /** Providers the operator turned off for this account only. */
  disabledProviders?: string[];
  // Rotation tracking (per-model via rotator)
  requestsSinceRotation: number;
  totalRequests: number;
  // Cooldown / exhaustion per-model
  cooldownsByModel: Record<string, number>;
  quotaExhaustedAt: number;
  // Quota tracking (from API) - per-model data
  quota: ModelQuota[];
  lastQuotaPoll: number;
  // Per-provider RAW POLL strings, accumulated by each adapter during a
  // quota cycle. The rotator emits one consolidated log per account/cycle
  // and resets the map.
  lastPollByProvider?: Record<string, string>;
  // Status
  lastUsed: number;
  lastError: string | null;
  consecutiveErrors: number;
  disabled: boolean; // permanently disabled (revoked token, etc.)
  flagged: boolean; // account-wide operator quarantine; provider quarantines live in quarantinedProviders
  flaggedAt?: number; // epoch ms when the flag/ban was first detected
  inFlightRequests: number;
  inFlightByModel: Record<string, number>;
  allowFreshWindowStartsOverride: boolean;
  dailyRequestCount: number;
  dailyRequestDay: string;
  healthScore: number;
  tokenBucket: {
    tokens: number;
    lastRefillAt: number;
  };
}

// Per-model rotation state tracked by the rotator
export interface ModelRotationState {
  activeAccountIndex: number;
  /** Preferred account for quota-aware policies while a temporary fallback is active. */
  stickyAccountIndex?: number;
  quotaAtRotationStart: number; // quota % when this account became active for this model
  requestsOnActiveAccount: number;
}

export interface PersistedSafetyState {
  day: string;
  projectRequests: Record<string, number>;
  projectModelBreakers: Record<string, number>;
  modelBreakers?: Record<string, number>;
  provider429Events: Array<{
    ts: number;
    projectId: string;
    modelKey: string;
    account: string;
  }>;
}

export interface PersistedDynamicModelOwnership {
  scopedModels: string[];
  accounts: Record<
    string,
    {
      credentialGenerationFingerprint: string;
      models: string[];
    }
  >;
}

export interface PersistedDynamicModelSnapshots {
  version: 1;
  accounts: Record<string, {
    credentialGenerationFingerprint: string;
    capturedAt: number;
    models: import("./providers/google-antigravity/dynamic-catalog.js").DynamicModelEntry[];
    defaultAgentModelId?: string;
  }>;
}

export interface PersistedState {
  dynamicModelSnapshots?: PersistedDynamicModelSnapshots;
  // Historical dynamic model IDs mapped to their shared quota pools.
  dynamicModelQuotaPools?: Record<string, string>;
  // Exact account ownership for dynamically discovered model IDs.
  dynamicModelOwnership?: PersistedDynamicModelOwnership;
  /** Discovered Antigravity AGY catalog entries preserved for instant warm-start listing. */
  agyModelCatalog?: import("./providers/antigravity-agy/catalog.js").AgyModelEntry[];
  /** Per-account normalized AGY model ownership preserved for instant warm-start routing. */
  agyModelOwnership?: Record<string, string[]>;
  // Per-model active account index
  modelAccounts: Record<string, number>;
  // Per-model request count on the active account
  modelRequestCounts?: Record<string, number>;
  // Per-model preferred account for quota-aware sticky/sequential fallback
  modelStickyAccounts?: Record<string, number>;
  // Legacy fallback
  currentIndex?: number;
  protectivePauseUntil?: number;
  protectivePauseReason?: string | null;
  allowFreshWindowStarts?: boolean;
  autoWarmupEnabled?: boolean;
  safety?: PersistedSafetyState;
  /** Conversation fingerprint -> account that served it; a different account must wait for compaction. */
  conversationLinks?: Record<string, { expiresAt: number; account: string }>;
  /** Epoch of conversationLinks; links from older releases are discarded on load. */
  conversationLinksVersion?: number;
  /** Models-page account switches keyed by getAccountIdentity; authoritative when present. */
  disabledProvidersByAccount?: Record<string, string[]>;
  accounts: Record<
    string,
    {
      totalRequests: number;
      dailyRequestCount?: number;
      dailyRequestDay?: string;
      cooldownUntil?: number; // legacy fallback
      cooldownsByModel?: Record<string, number>;
      quotaExhaustedAt: number;
      disabled: boolean;
      flagged: boolean;
      flaggedAt?: number | null;
      flagReason?: string | null;
      /** Legacy whole-account sanction state; migrated to quarantinedProviders on load. */
      antigravitySanction?: AntigravitySanction;
      quarantinedProviders?: Record<string, ProviderQuarantine>;
      allowFreshWindowStartsOverride?: boolean;
      disabledProviders?: string[];
      quota?: ModelQuota[];
      lastQuotaPoll?: number;
    }
  >;
}

// Version check info for dashboard
export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  checkedAt: number;
}

// Admin broadcast notification
export interface AdminNotification {
  id: string;
  type: "info" | "warning" | "critical";
  title: string;
  message: string;
  createdAt: string;
  actionUrl?: string | null;
  actionLabel?: string | null;
}

// Dashboard API response
export interface StatusResponse {
  version: string;
  /** Stable public Models state; changes invalidate the dashboard catalog. */
  modelCatalogRevision?: string;
  proxyPort: number;
  requestsPerRotation: number;
  maxConcurrentRequestsPerAccount: number;
  totalRequestsAllAccounts: number;
  uptime: number;
  // Per-model active account
  activeAccounts: Record<string, string>;
  accounts: AccountStatus[];
  protectivePauseUntil: number;
  protectivePauseRemaining: number;
  protectivePauseReason: string | null;
  operatorControls: {
    allowFreshWindowStarts: boolean;
    autoWarmupEnabled: boolean;
    /** Google kickstarts need TUXEVIL_ROTATOR_GOOGLE_KICKSTART=true. */
    googleKickstartEnabled?: boolean;
  };
  security: {
    adminTokenConfigured: boolean;
    warning: string | null;
    bindHost: string;
    /** Running in a container, where binding 0.0.0.0 is expected. */
    inContainer?: boolean;
  };
  routingDiagnostics: Record<string, RoutingModelDiagnostics>;
  ollamaModels: string[];
  codexModels?: string[];
  agyModels?: string[];
  // Present only when at least one account carries an ollama credential.
  modelTierAccess?: Record<string, ModelTierAccess>;
  predictions: Record<string, ExhaustionPrediction>;
  circuitBreakers: {
    model: Record<string, { until: number; remainingMs: number }>;
    project: Record<string, { until: number; remainingMs: number }>;
  };
  routingHealth: {
    state: "healthy" | "paused" | "cooldown_wait" | "busy" | "stopped";
    reason: string;
    nextRetryIn: number;
    availableCount: number;
    readyCount: number;
    activeCount: number;
    cooldownCount: number;
    busyCount: number;
    flaggedCount: number;
    disabledCount: number;
    errorCount: number;
  };
  recentEvents: RecentEvent[];
  requestLog: RequestLogEntry[];
  tokenUsage: TokenUsageData;
  latencyStats: Record<
    string,
    {
      ttfb: { p50: number; p95: number };
      total: { p50: number; p95: number };
      count: number;
    }
  >;
  updateInfo?: UpdateInfo;
  notifications?: AdminNotification[];
  hostedOAuthConfigured?: boolean;
}

export interface AccountAuthWarning {
  code: "missing-aicode-scope";
  message: string;
  rules: {
    personalConsumer: boolean;
    inferenceTrafficMigration: boolean;
    missingAicodeScope: boolean;
  };
}

export interface AccountStatus {
  /** Stable account identity for exact Models-page targets; email is a legacy fallback. */
  id?: string;
  email: string;
  label: string;
  /** Provider id, e.g. "google-antigravity" | "ollama". */
  provider: string;
  status:
    | "active"
    | "ready"
    | "cooldown"
    | "exhausted"
    | "disabled"
    | "flagged"
    | "error"
    // Every provider on the account is turned off on the Models page.
    | "off";
  // Which models this account is currently active for
  activeForModels: string[];
  requestsSinceRotation: number;
  totalRequests: number;
  dailyRequestCount: number;
  dailyAccountStopRequests: number;
  dailyProjectRequestCount: number;
  dailyProjectStopRequests: number;
  cooldownsByModel: Record<string, number>;
  lastUsed: number;
  lastError: string | null;
  flaggedAt?: number | null;
  consecutiveErrors: number;
  hasValidToken: boolean;
  /** Provider-scoped authentication failures; sibling providers may remain usable. */
  invalidProviders?: Record<string, string>;
  /** Provider-triggered quarantines; only these providers are out of rotation. */
  quarantinedProviders?: Record<string, ProviderQuarantine>;
  /** Provider-scoped cooldown deadlines, kept separate from account breakers. */
  providerCooldowns?: Record<string, number>;
  /** Providers the operator turned off for this account only. */
  disabledProviders?: string[];
  quota: ModelQuota[];
  inFlightRequests: number;
  inFlightByModel: Record<string, number>;
  // Pro family sharing
  proDetected: boolean;
  tier: AccountTier;
  healthScore: number;
  tokenBucket: {
    enabled: boolean;
    tokens: number;
    capacity: number;
    nextRefillInMs: number;
  };
  allowFreshWindowStartsOverride: boolean;
  effectiveFreshWindowStartsAllowed: boolean;
  /** Non-blocking auth warning when all re-auth conditions match (e.g. missing AICode scope). */
  authWarning?: AccountAuthWarning | null;
}

export interface HealthScoreBreakdown {
  quotaComponent: number;
  errorPenalty: number;
  cooldownPenalty: number;
  availabilityPenalty: number;
  score: number;
}

export interface RoutingAccountDiagnostic {
  /** Stable account identity; older diagnostic producers may omit it. */
  id?: string;
  email: string;
  label: string;
  status: AccountStatus["status"];
  score: number | null;
  timerPriority: number | null;
  quota: number | null;
  tier: AccountTier;
  healthScore: number;
  healthBreakdown: HealthScoreBreakdown;
  distance: number | null;
  tokenBucket: {
    enabled: boolean;
    tokens: number;
    capacity: number;
    nextRefillInMs: number;
  };
  rejectedReason: RoutingRejectionReason | null;
  rejectedDetail: string | null;
}

export interface RoutingModelDiagnostics {
  modelKey: string;
  policy: RoutingPolicy;
  selectedEmail: string | null;
  reason: string;
  availableCandidates: number;
  rejectedCandidates: number;
  accounts: RoutingAccountDiagnostic[];
}

export interface RecentEvent {
  timestamp: number;
  source: "rotator" | "proxy";
  level: "info" | "warn" | "error";
  message: string;
}

export interface RequestLogEntry {
  timestamp: number;
  model: string;
  account: string;
  statusCode: number;
  ttfbMs: number;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
}

// Token usage tracking — tiered time-series
export interface TokenBucket {
  period: string; // key: "2026-04-28T12:05" (min), "2026-04-28T12" (hour), "2026-04-28" (day), "2026-04" (month)
  inputTokens: number;
  outputTokens: number;
  requests: number;
  byModel: Record<
    string,
    { inputTokens: number; outputTokens: number; requests: number }
  >;
}

export interface TokenUsageTiered {
  minutes: TokenBucket[]; // current hour, max 60
  hours: TokenBucket[]; // last 7 days, max 168
  days: TokenBucket[]; // last year, max 365
  months: TokenBucket[]; // historical, unlimited
}

export interface TokenUsageData {
  minutes: TokenBucket[];
  hours: TokenBucket[];
  days: TokenBucket[];
  months: TokenBucket[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalRequests: number;
  tokensByModel: Record<
    string,
    { input: number; output: number; requests: number }
  >;
  savings: {
    totalUsd: number;
    byModel: Record<
      string,
      { inputUsd: number; outputUsd: number; totalUsd: number }
    >;
  };
}

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cachingPer1M?: number;
  cachingStoragePer1MPerHour?: number;
}

// Pricing per 1M tokens (USD) — what these would cost on paid APIs.
// Source audit and estimation limits: docs/model-pricing.md (2026-11-23).
export const MODEL_PRICING: Record<string, ModelPricing> = {
  "claude-opus-4-6-thinking": { inputPer1M: 5.0, outputPer1M: 25.0 },
  "claude-sonnet-4-6": { inputPer1M: 3.0, outputPer1M: 15.0 },
  // Official Anthropic pricing verified 2026-11-23:
  // https://platform.claude.com/docs/en/about-claude/pricing
  "claude-opus-5-5": {
    inputPer1M: 4.0,
    outputPer1M: 20.0,
    cachingPer1M: 0.2,
  },
  "claude-sonnet-5-5": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.1,
  },
  "gemini-3.1-pro": { inputPer1M: 2.0, outputPer1M: 12.0 },
  "gemini-3.1-pro-low": { inputPer1M: 2.0, outputPer1M: 12.0 },
  "gemini-3.1-pro-high": { inputPer1M: 2.0, outputPer1M: 12.0 },
  "gemini-3.1-pro-preview-customtools": { inputPer1M: 2.0, outputPer1M: 12.0 },
  "gemini-3-flash": { inputPer1M: 0.5, outputPer1M: 3.0 },
  // Standard introductory rates verified 2026-10-25; double on 2027-01-01.
  // https://ai.google.dev/gemini-api/docs/pricing
  "gemini-3.6-flash": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  "gemini-3.6-flash-high": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  "gemini-3.6-flash-medium": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  "gemini-3.6-flash-low": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  "gemini-3.6-flash-tiered": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  // Gemini 3.7 Flash tiered — public Gemini API equivalent-value pricing,
  // verified on the official Gemini API / Google Cloud pricing pages
  // 2026-08-13. Introductory rates through 2026-12-31. From 2027-01-01
  // these double to: input 1.50, output 7.50, cached input 0.15, cache
  // storage 1.00 (USD per 1M tokens / per 1M tokens/hour) — update this
  // static entry when the introductory period ends.
  "gemini-3.7-flash": { inputPer1M: 0.75, outputPer1M: 3.75, cachingPer1M: 0.075, cachingStoragePer1MPerHour: 0.5 },
  "gemini-3.7-flash-low": { inputPer1M: 0.75, outputPer1M: 3.75, cachingPer1M: 0.075, cachingStoragePer1MPerHour: 0.5 },
  "gemini-3.7-flash-medium": { inputPer1M: 0.75, outputPer1M: 3.75, cachingPer1M: 0.075, cachingStoragePer1MPerHour: 0.5 },
  "gemini-3.7-flash-high": { inputPer1M: 0.75, outputPer1M: 3.75, cachingPer1M: 0.075, cachingStoragePer1MPerHour: 0.5 },
  "gemini-3.7-flash-tiered": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  // Gemini 3.8 Flash — introductory public Gemini API pricing verified
  // 2026-11-23. These rates double on 2027-01-01. Antigravity exposes
  // separate low/medium/high model ids plus effort alias and tiered id.
  "gemini-3.8-flash": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  "gemini-3.8-flash-tiered": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  "gemini-3.8-flash-low": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  "gemini-3.8-flash-medium": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  "gemini-3.8-flash-high": {
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cachingPer1M: 0.075,
    cachingStoragePer1MPerHour: 0.5,
  },
  // Gemini 4 Carbon & Argon: standard rates through 2026-11-30; then 4/20/0.2.
  // Implicit cache only. https://ai.google.dev/gemini-api/docs/pricing (verified 2026-11-23).
  "gemini-4-carbon": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.1,
  },
  "gemini-4-argon": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.1,
  },
  "gemini-4-argon-disabled": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.1,
  },
  "gemini-4-argon-low": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.1,
  },
  "gemini-4-argon-medium": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.1,
  },
  "gemini-4-argon-high": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.1,
  },
  // Gemini 4 Neon: standard paid tier rates, implicit cache only (verified 2026-11-23).
  "gemini-4-neon": {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachingPer1M: 0.15,
  },
  "gemini-4-neon-low": {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachingPer1M: 0.15,
  },
  "gemini-4-neon-medium": {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachingPer1M: 0.15,
  },
  "gemini-4-neon-high": {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachingPer1M: 0.15,
  },
  "gemini-4-neon-xhigh": {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cachingPer1M: 0.15,
  },
  // Gemini 4 Hydrogen: standard paid tier rates, implicit cache only (verified 2026-11-23).
  "gemini-4-hydrogen": {
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    cachingPer1M: 0.075,
  },
  "gemini-4-hydrogen-low": {
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    cachingPer1M: 0.075,
  },
  "gemini-4-hydrogen-medium": {
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    cachingPer1M: 0.075,
  },
  "gemini-4-hydrogen-high": {
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    cachingPer1M: 0.075,
  },
  "gemini-4-hydrogen-xhigh": {
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    cachingPer1M: 0.075,
  },
  "gemini-4-hydrogen-tiered": {
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    cachingPer1M: 0.075,
  },
  "gemini-4-hydrogen-sonar": {
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    cachingPer1M: 0.075,
  },
  "gpt-oss-120b-medium": { inputPer1M: 2.0, outputPer1M: 10.0 },

  // OpenAI Codex API-equivalent standard short-context rates, checked against
  // https://developers.openai.com/api/docs/pricing on 2026-11-23.
  // Spend logs use aggregate input/output tokens;
  // cache rates are metadata and are not applied separately.
  "gpt-6.2-astra": {
    inputPer1M: 8.0,
    outputPer1M: 40.0,
    cachingPer1M: 0.4,
  },
  "gpt-6.2-sol": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.1,
  },
  "gpt-6.1-sol": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.1,
  },
  "gpt-6.1-terra": {
    inputPer1M: 1.0,
    outputPer1M: 5.0,
    cachingPer1M: 0.05,
  },
  "gpt-6-astra": {
    inputPer1M: 10.0,
    outputPer1M: 50.0,
    cachingPer1M: 1.0,
  },
  "gpt-6-sol": {
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cachingPer1M: 0.2,
  },
  "gpt-6-luna": {
    inputPer1M: 0.1,
    outputPer1M: 0.5,
    cachingPer1M: 0.01,
  },
  // Promotional pricing available through 2026-11-30.
  "gpt-5.6-sol": {
    inputPer1M: 4.0,
    outputPer1M: 20.0,
    cachingPer1M: 0.40,
  },
  "gpt-5.6-terra": {
    inputPer1M: 2.0,
    outputPer1M: 12.0,
    cachingPer1M: 0.20,
  },
  "gpt-5.6-luna": {
    inputPer1M: 0.20,
    outputPer1M: 1.20,
    cachingPer1M: 0.02,
  },

  // Ollama Cloud standard USD/1M rates, verified 2026-11-23:
  // https://ollama.com/pricing. Aggregates do not track cache hits or off-peak
  // billing, so savings represent standard list-price value, not a net saving.
  "beam": { inputPer1M: 0.125, outputPer1M: 0.40, cachingPer1M: 0.015 },
  "gpt-oss:20b": { inputPer1M: 0.07, outputPer1M: 0.30, cachingPer1M: 0.035 },
  "gpt-oss:120b": { inputPer1M: 0.15, outputPer1M: 0.60, cachingPer1M: 0.014 },
  "deepseek-v4.1-flash": { inputPer1M: 0.30, outputPer1M: 1.20, cachingPer1M: 0.006 },
  "deepseek-v4.1-flash:1017": { inputPer1M: 0.30, outputPer1M: 1.20, cachingPer1M: 0.006 },
  "deepseek-v4-pro": { inputPer1M: 1.32, outputPer1M: 3.96, cachingPer1M: 0.044 },
  "glm-5.2": { inputPer1M: 1.40, outputPer1M: 4.40, cachingPer1M: 0.26 },
  "glm-5.3": { inputPer1M: 1.40, outputPer1M: 4.40, cachingPer1M: 0.26 },
  "glm-5.3-flash": { inputPer1M: 0.15, outputPer1M: 0.50, cachingPer1M: 0.03 },
  "gemma4": { inputPer1M: 0.14, outputPer1M: 0.40, cachingPer1M: 0.05 },
  "gemma4:31b": { inputPer1M: 0.14, outputPer1M: 0.40, cachingPer1M: 0.05 },
  "hy4": { inputPer1M: 0.834, outputPer1M: 2.501, cachingPer1M: 0.042 },
  "inkling-2-small": { inputPer1M: 0.30, outputPer1M: 1.00, cachingPer1M: 0.03 },
  "kimi-k2.6": { inputPer1M: 0.95, outputPer1M: 4.00, cachingPer1M: 0.16 },
  "kimi-k2.7-code": { inputPer1M: 0.95, outputPer1M: 4.00, cachingPer1M: 0.19 },
  "kimi-k3": { inputPer1M: 3.00, outputPer1M: 15.00, cachingPer1M: 0.30 },
  "kimi-k3.1-pro": { inputPer1M: 2.00, outputPer1M: 10.00, cachingPer1M: 0.20 },
  "mimo-v2.6-flash": { inputPer1M: 0.14, outputPer1M: 0.28, cachingPer1M: 0.0028 },
  "mimo-v2.6-pro": { inputPer1M: 0.435, outputPer1M: 0.87, cachingPer1M: 0.0036 },
  "minimax-m2.7": { inputPer1M: 0.30, outputPer1M: 1.20, cachingPer1M: 0.06 },
  "minimax-m3": { inputPer1M: 0.60, outputPer1M: 2.40, cachingPer1M: 0.12 },
  "minimax-m3.1-flash": { inputPer1M: 0.15, outputPer1M: 0.60, cachingPer1M: 0.015 },
  "mistral-large-4": { inputPer1M: 0.70, outputPer1M: 2.10, cachingPer1M: 0.07 },
  "mistral-large-3": { inputPer1M: 0.50, outputPer1M: 1.50 },
  "mistral-large-3:675b": { inputPer1M: 0.50, outputPer1M: 1.50 },
  "muse-spark-open": { inputPer1M: 1.25, outputPer1M: 4.25, cachingPer1M: 0.15 },
  "nemotron-3-nano": { inputPer1M: 0.06, outputPer1M: 0.24 },
  "nemotron-3-nano:30b": { inputPer1M: 0.06, outputPer1M: 0.24 },
  "nemotron-3-super": { inputPer1M: 0.015, outputPer1M: 0.60, cachingPer1M: 0.015 },
  "nemotron-3-ultra": { inputPer1M: 0.10, outputPer1M: 3.00, cachingPer1M: 0.10 },

  // Retired/versioned models absent from the current official table. Preserve
  // their historical operator-supplied estimates; do not map to newer releases.
  "deepseek-v4-flash:0731": { inputPer1M: 0.14, outputPer1M: 0.28, cachingPer1M: 0.0028 },
  "deepseek-v4-pro:0813": { inputPer1M: 1.74, outputPer1M: 3.48 },
  "qwen3.5:397b": { inputPer1M: 0.60, outputPer1M: 3.60 },
  "glm-5.1": { inputPer1M: 0.80, outputPer1M: 2.56 },

  // OpenCode Zen free models — zero provider cost (USD per 1M tokens)
  "big-pickle":                    { inputPer1M: 0.00, outputPer1M: 0.00 },
  "mimo-v2.5-free":                { inputPer1M: 0.00, outputPer1M: 0.00 },
  "ling-3.0-flash-fin-free":       { inputPer1M: 0.00, outputPer1M: 0.00 },
  "nemotron-3-ultra-free":         { inputPer1M: 0.00, outputPer1M: 0.00 },
  "nemotron-3.5-lightning-free":   { inputPer1M: 0.00, outputPer1M: 0.00 },
  "muse-spark-1.3-contributor-free": { inputPer1M: 0.00, outputPer1M: 0.00 },

};

/**
 * Resolves pricing for a model, using exact lookup first and dynamic family fallbacks
 * for newly released models without manual pricing entries.
 */
export function getModelPricing(model: string): ModelPricing | undefined {
  if (!model) return undefined;
  if (MODEL_PRICING[model]) return MODEL_PRICING[model];
  const lower = model.toLowerCase();
  if (MODEL_PRICING[lower]) return MODEL_PRICING[lower];
  // Ollama uses -cloud suffixes and provider-prefixed ids. Resolve only exact
  // aliases, before the unrelated Antigravity GPT-OSS family fallback.
  const ollamaId = lower.replace(/^ollama\//, "").replace(/(?::cloud|-cloud)$/, "");
  if (ollamaId !== lower) {
    return MODEL_PRICING[ollamaId];
  }
  // Dynamic family fallbacks for unseen future models. Keep provider and
  // version checks explicit so an unrelated model containing "flash" cannot
  // inherit Gemini pricing.
  if (lower.includes("claude") && lower.includes("opus")) {
    if (lower.includes("5-5") || lower.includes("5.5")) {
      return MODEL_PRICING["claude-opus-5-5"];
    }
    return MODEL_PRICING["claude-opus-4-6-thinking"];
  }
  if (lower.includes("claude") && lower.includes("sonnet")) {
    if (lower.includes("5-5") || lower.includes("5.5")) {
      return MODEL_PRICING["claude-sonnet-5-5"];
    }
    return MODEL_PRICING["claude-sonnet-4-6"];
  }
  if (lower.includes("gemini")) {
    if (lower.includes("4-carbon") || lower.includes("4.0-carbon")) {
      return MODEL_PRICING["gemini-4-carbon"];
    }
    if (lower.includes("4-argon") || lower.includes("4.0-argon")) {
      return MODEL_PRICING["gemini-4-argon"];
    }
    if (lower.includes("4-neon") || lower.includes("4.0-neon")) {
      return MODEL_PRICING["gemini-4-neon"];
    }
    if (lower.includes("4-hydrogen") || lower.includes("4.0-hydrogen")) {
      return MODEL_PRICING["gemini-4-hydrogen"];
    }
    if (lower.includes("3.8") && lower.includes("flash")) {
      return MODEL_PRICING["gemini-3.8-flash-high"];
    }
    if (lower.includes("3.7") && lower.includes("flash")) {
      return MODEL_PRICING["gemini-3.7-flash-tiered"];
    }
    if (lower.includes("3.6") && lower.includes("flash")) {
      return MODEL_PRICING["gemini-3.6-flash-high"];
    }
    if (lower.includes("flash")) return MODEL_PRICING["gemini-3-flash"];
    if (lower.includes("pro")) return MODEL_PRICING["gemini-3.1-pro"];
  }
  if (lower.includes("gpt-oss")) return MODEL_PRICING["gpt-oss-120b-medium"];
  return undefined;
}

// Static Ollama Cloud model catalog used to identify known non-Google model IDs.
// Ollama Cloud no longer offers a free tier; all models require a paid plan/credits.
export type ModelTierAccess = "free" | "subscription";
export const MODEL_TIER_ACCESS: Record<string, ModelTierAccess> = {
  "beam":                         "subscription",
  "gpt-oss:20b":                  "subscription",
  "gpt-oss:120b":                 "subscription",
  "gemma4:31b":                   "subscription",
  "nemotron-3-nano:30b":          "subscription",
  "nemotron-3-super":             "subscription",
  "nemotron-3-ultra":             "subscription",
  "deepseek-v4.1-flash:1017":     "subscription",
  "minimax-m3.1-flash":           "subscription",
  "deepseek-v4-flash:0731":       "subscription",
  "deepseek-v4-pro:0813":         "subscription",
  "glm-5.1":                      "subscription",
  "glm-5.2":                      "subscription",
  "glm-5.3":                      "subscription",
  "glm-5.3-flash":                "subscription",
  "kimi-k2.6":                    "subscription",
  "kimi-k2.7-code":               "subscription",
  "kimi-k3":                      "subscription",
  "minimax-m2.7":                 "subscription",
  "minimax-m3":                   "subscription",
  "mistral-large-3:675b":         "subscription",
  "qwen3.5:397b":                 "subscription",
};

export const TOKEN_URL = "https://oauth2.googleapis.com/token";

/**
 * Legacy compatibility client used by existing installations.
 *
 * Operator-provided ANTIGRAVITY_CLIENT_ID and ANTIGRAVITY_CLIENT_SECRET
 * take precedence in src/oauth.ts. Keep this fallback only so upgrades do
 * not break existing account refresh and login flows.
 */
export const CLIENT_ID = atob(
  "MTA3MTAwNjA2MDU5MS10bWhzc2luMmgyMWxjcmUyMzV2dG9sb2poNGc0MDNlcC5hcHBzLmdvb2dsZXVzZXJjb250ZW50LmNvbQ==",
);
export const CLIENT_SECRET = atob(
  "R09DU1BYLUs1OEZXUjQ4NkxkTEoxbUxCOHNYQzR6NnFEQWY=",
);

// Production default: use the daily Cloud Code Assist endpoint. The proxy
// forwarder supports cascading if additional verified endpoints are added here.
export const ANTIGRAVITY_ENDPOINTS = [
  "https://daily-cloudcode-pa.googleapis.com",
] as const;

// Maps each quota pool key (Google quota API) to the cheapest upstream model
// used for kickstart warmup requests. The pool key is the canonical family key
// from QUOTA_MODEL_KEYS (i.e. "claude" or "gemini"), not an altKey/request model name.
export const KICKSTART_MODEL_FOR_QUOTA_POOL: Record<string, string> = {
  "claude": "gpt-oss-120b-medium",
  "gemini": "gemini-3.8-flash-tiered",
};

// Ordered fallback candidates per Antigravity quota pool (cheapest first; never Opus).
export const KICKSTART_FALLBACK_MODELS_FOR_QUOTA_POOL: Record<string, readonly string[]> = {
  claude: ["gpt-oss-120b-medium", "claude-sonnet-4-6"],
};

// Paid (Pro/Ultra) Antigravity accounts advertise Claude 5.5 models and can hit
// 503 on gpt-oss-120b-medium; prefer the cheapest low-effort Sonnet 5.5 model first.
export const KICKSTART_PRO_MODELS_FOR_QUOTA_POOL: Record<string, readonly string[]> = {
  claude: [
    "claude-sonnet-5-5-low",
    "claude-sonnet-5-5-medium",
    "claude-sonnet-4-6",
    "gpt-oss-120b-medium",
  ],
};

export const AICODE_SCOPE = "https://www.googleapis.com/auth/aicode";

export const AICODE_ENDPOINTS = [
  "https://aicode.googleapis.com",
];

export const QUOTA_API_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
export const QUOTA_SUMMARY_API_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
export const LOAD_CODE_ASSIST_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
export const LIST_EXPERIMENTS_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:listExperiments";
export const FETCH_ADMIN_CONTROLS_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAdminControls";
export const FETCH_USER_INFO_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo";
export const WRITE_TRAJECTORY_ACLS_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:writeTrajectoryAcls";

export const CLEARCUT_LOG_ENDPOINTS = [
  "https://play.googleapis.com/log",
];

// ── Ollama Cloud endpoints ──────────────────────────────────────────
export const OLLAMA_API_BASE = "https://ollama.com/api";
export const OLLAMA_OPENAI_BASE = "https://ollama.com/v1";
export const OLLAMA_BALANCE_URL = "https://ollama.com/api/balance";
export const OLLAMA_USAGE_URL = "https://ollama.com/api/usage";
export const OLLAMA_TAGS_URL = "https://ollama.com/api/tags";
// Mutable so tests can redirect to a local stub (same pattern as ANTIGRAVITY_ENDPOINTS).
export const OLLAMA_CHAT_ENDPOINTS = ["https://ollama.com/api/chat"];
export const OLLAMA_CHAT_URL = OLLAMA_CHAT_ENDPOINTS[0];

// User-Agent sent to ollama.com (defaults are spoofed per docs examples).
export const OLLAMA_USER_AGENT =
  process.env.TUXEVIL_ROTATOR_OLLAMA_USER_AGENT ||
  process.env.OLLAMA_ROTATOR_USER_AGENT ||
  "ollama-rotator/1.0";

// TTL for the cached /api/tags listing (model catalog refresh).
export const TAGS_CACHE_TTL_MS = 5 * 60 * 1000;
export const ANTIGRAVITY_VERSION =
  rotatorEnv("ANTIGRAVITY_VERSION") ||
  process.env.PI_AI_ANTIGRAVITY_VERSION ||
  "2.43.1";
export const ANTIGRAVITY_BUILD_CL =
  rotatorEnv("ANTIGRAVITY_BUILD_CL") || "1051926885";
export const AGY_CLI_VERSION = rotatorEnv("AGY_CLI_VERSION") || "1.6.4";
export const ANTIGRAVITY_OS_TYPE =
  process.platform === "win32" ? "windows" : process.platform;
export const ANTIGRAVITY_ARCH =
  process.arch === "x64" ? "amd64" : process.arch;
export const DEFAULT_ANTIGRAVITY_USER_AGENT =
  rotatorEnv("ANTIGRAVITY_USER_AGENT") ||
  `antigravity/cli/${AGY_CLI_VERSION} (aidev_client; os_type=${ANTIGRAVITY_OS_TYPE}; arch=${ANTIGRAVITY_ARCH}; cl=${ANTIGRAVITY_BUILD_CL}; auth_method=consumer)`;
export const QUOTA_USER_AGENT =
  rotatorEnv("QUOTA_USER_AGENT") ||
  DEFAULT_ANTIGRAVITY_USER_AGENT;
export const REQUEST_USER_AGENT =
  rotatorEnv("REQUEST_USER_AGENT") || QUOTA_USER_AGENT;
// language_server refreshes tokens through golang.org/x/oauth2 on a plain Go
// http.Client, which sends Go's default User-Agent to oauth2.googleapis.com.
export const OAUTH_TOKEN_USER_AGENT =
  rotatorEnv("OAUTH_TOKEN_USER_AGENT") || "Go-http-client/1.1";
export const CLEARCUT_USER_AGENT =
  rotatorEnv("CLEARCUT_USER_AGENT") || "Go-http-client/2.0";
// codeassistclient.init: USER_INFO_OVERRIDE_URL or the v2 userinfo endpoint.
export const GOOGLE_USERINFO_ENDPOINTS = [
  "https://www.googleapis.com/oauth2/v2/userinfo",
];
export const GOOGLE_USERINFO_URL = GOOGLE_USERINFO_ENDPOINTS[0];
export function resolveAntigravityProtoPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "darwin") {
    return arch === "x64" ? "DARWIN_AMD64" : "DARWIN_ARM64";
  }
  if (platform === "win32") {
    return "WINDOWS_AMD64";
  }
  return arch === "arm64" ? "LINUX_ARM64" : "LINUX_AMD64";
}
export interface AntigravityClientMetadata {
  ideType: "ANTIGRAVITY";
  ideVersion: string;
  platform: string;
  pluginType: "GEMINI";
  ideName: "antigravity";
}
export const ANTIGRAVITY_CLIENT_METADATA: AntigravityClientMetadata = {
  ideType: "ANTIGRAVITY",
  ideVersion: ANTIGRAVITY_VERSION,
  platform: resolveAntigravityProtoPlatform(),
  pluginType: "GEMINI",
  ideName: "antigravity",
};
export const REQUEST_GOOG_API_CLIENT =
  rotatorEnv("X_GOOG_API_CLIENT") ||
  "google-cloud-sdk vscode_cloudshelleditor/0.1";
export const REQUEST_CLIENT_METADATA =
  rotatorEnv("CLIENT_METADATA") ||
  JSON.stringify({
    ideType: "ANTIGRAVITY",
    platform: "MACOS",
    pluginType: "GEMINI",
  });
// Antigravity.app `antigravity_identity` template (non-autonomous). Google ties
// it to prediction_service/config/abuse.pi, so the text must match the app.
/** Identity when the account's `generic-system-prompt` experiment is on. */
export const ANTIGRAVITY_IDENTITY_PROMPT_GENERIC =
  "You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.\n" +
  "You are working with a USER to solve their task.\n" +
  "The USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.";
/** Identity when the account's `generic-system-prompt` experiment is off. */
export const ANTIGRAVITY_IDENTITY_PROMPT_LEGACY =
  "You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.\n" +
  "You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\n" +
  "The USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.";
/** Default identity when the account's experiment is unknown (rolled out to all observed accounts). */
export const ANTIGRAVITY_IDENTITY_PROMPT = ANTIGRAVITY_IDENTITY_PROMPT_GENERIC;

// ── Virtual Keys & Spend Logging ─────────────────────────────────────

export interface VirtualKey {
  tokenHash: string;
  keyName: string;
  keyAlias: string;
  userId?: string | null;
  models?: string[];
  metadata?: Record<string, unknown>;
  blocked: boolean;
  lastActive?: string | null;
  createdAt: string;
  createdBy?: string | null;
}

export interface SpendLog {
  requestId: string;
  apiKeyHash?: string | null;
  keyAlias?: string | null;
  keyName?: string | null;
  model: string;
  accountEmail?: string | null;
  callType: string;
  status: "success" | "failure";
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost?: number;
  startTime: string;
  endTime: string;
  ttfbMs?: number | null;
  durationMs: number;
  requestMessages?: unknown;
  responseContent?: unknown;
  metadata?: Record<string, unknown>;
  requesterIp?: string | null;
  createdAt?: string;
}

export interface DailySpend {
  apiKeyHash?: string | null;
  model: string;
  date: string;
  promptTokens: number;
  completionTokens: number;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  totalDurationMs: number;
}
