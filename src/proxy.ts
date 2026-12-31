import { serveAccessProbe } from "./access-probe.js";
import { requiresAntigravityAccessPolicy, type AutoAccountScope } from "./auto-model-access.js";
import { classifyAccessObservation, observeAccessAttempt, logAccessPolicyShadow } from "./access-evidence.js";
import { serveModelAccessApi, serveProviderPlanApi } from "./model-access-api.js";
import { createUsageLimitsHandler, USAGE_LIMITS_PATH } from "./usage-limits.js";
import { carriesUsageReadToken } from "./usage-limits-auth.js";
import { serveServingCreditsApi } from "./serving-credits.js";
// HTTP reverse proxy - forwards requests to Antigravity with credential rotation

import {
  buildRotatorResponseHeaders,
  maskAccountLabel,
} from "./response-headers.js";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Readable, type Duplex } from "node:stream";
import {
  classifyEffortRoutingModel,
  getEffortRoutingRule,
  applyModelAlias,
  resolveQuotaModelKey,
  resolveDisplayModelKey,
} from "./types.js";
import type { AccountRuntime } from "./types.js";
import { getAccountIdentity, getCredentialGeneration } from "./account-identity.js";
import type { AccountRotator } from "./rotator.js";
import { COMPACT_SESSION_REQUIRED, conversationGuardMode } from "./conversation-guard.js";
import { DEFAULT_PROVIDER, getProviderAdapter, getProviderForAccount, findProviderForModel, isKnownProvider } from "./providers/registry.js";
import { ANTIGRAVITY_AGY_PROVIDER_ID } from "./providers/antigravity-agy/identity.js";
import { AgyRpcError } from "./providers/antigravity-agy/ls-client.js";
import { mapRpcErrorToResponse } from "./providers/antigravity-agy/forward.js";
import {
  isProviderModelOff,
  isRequestOff,
  modelOffMessage,
  routedProviderId,
  type ModelCatalogSource,
} from "./model-catalog.js";
import { isRecord } from "./compat/schema-sanitizer.js";
import type { ProviderAdapter, StreamAccumulator } from "./providers/adapter.js";
import {
  isCodeAssistAction,
  validateCodeAssistPayload,
  type CodeAssistAction,
} from "./providers/google-antigravity/code-assist.js";
import {
  forwardRequest,
  SseEventAccumulator,
  extractUsageFromSseEvent,
  GOOGLE_BENCHMARK_CONSTANTS,
} from "./providers/google-antigravity/forward.js";
import { isDynamicallyAvailableAntigravityModel } from "./providers/google-antigravity/catalog.js";
import {
  ANTIGRAVITY_LOCATION_BLOCK_COOLDOWN_MS,
  antigravityAiPolicyReason,
  antigravityQuarantineReason,
  antigravityValidationRequiredReason,
  isAntigravityAccountSanction,
  parseAntigravityAccountSanction,
  parseAntigravityAiPolicyRequired,
  parseAntigravityLocationBlock,
  parseAntigravityValidationRequired,
} from "./providers/google-antigravity/account-sanction.js";
import { dynamicCatalog } from "./providers/google-antigravity/dynamic-catalog.js";
export { forwardRequest, SseEventAccumulator, extractUsageFromSseEvent };

/**
 * Links client disconnect events (`aborted`/`close`) to an AbortController,
 * ignoring normal `close` after `res.writableEnded` so finished responses do not
 * emit synthetic 499s, and detaches listeners on `finish` or explicit `cleanup()`.
 */
export function attachClientAbortController(
  req: IncomingMessage,
  res: ServerResponse,
): { controller: AbortController; signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const cleanup = (): void => {
    req.off("aborted", abort);
    if (typeof res.off === "function") {
      res.off("close", abort);
      res.off("finish", cleanup);
    }
  };
  const abort = (): void => {
    cleanup();
    if (!res.writableEnded) controller.abort();
  };
  req.once("aborted", abort);
  if (typeof res.once === "function") {
    res.once("close", abort);
    res.once("finish", cleanup);
  }
  if (req.aborted || res.destroyed) abort();
  return { controller, signal: controller.signal, cleanup };
}
import {
  serveStatusApi,
  serveConfigApi,
  serveConfigExportApi,
  serveConfigImportApi,
  serveEnableApi,
  serveDisableApi,
  serveQuarantineApi,
  serveRestoreApi,
  serveRefreshQuotaApi,
  serveRemoveAccountApi,
  serveSetTierApi,
  serveFreshWindowStartsApi,
  serveAccountFreshWindowStartsApi,
  serveClearInFlightApi,
  serveClearBreakerApi,
  serveKickstartApi,
  serveAutoWarmupApi,
  serveGenerateVirtualKeyApi,
  serveListVirtualKeysApi,
  serveGetVirtualKeyApi,
  serveUpdateVirtualKeyApi,
  serveDeleteVirtualKeyApi,
  serveGetSpendLogsApi,
  serveGetSpendSummaryApi,
  serveGetSpendByKeyApi,
  serveModelsApi,
  serveCatalogApi,
  serveSessionInfoApi,
  serveCreateSessionApi,
  serveDeleteSessionApi,
  redirectDashboardTokenLink,
  serveDashboardSnapshotApi,
  serveDashboardUsageApi,
  serveDashboardActivityApi,
  serveDashboardUsageExportApi,
} from "./dashboard.js";
import {
  prewarmDashboard,
  serveDashboardAsset,
  serveDashboardShell,
} from "./dashboard-app.js";
import { DashboardLiveHub } from "./dashboard-live.js";
import { isDbConfigured } from "./db-store.js";
import {
  handleHostedCallback,
  serveLoginLanding,
  startHostedLogin,
  serveCliLogin,
  handleCliLoginApi,
} from "./onboarding.js";
import { requireAdmin } from "./admin-auth.js";
import { getMaxBodyBytes, PayloadTooLargeError, readLimitedBody } from "./body-limit.js";
import { validateConfig, validateProxyRequestBody } from "./validators.js";
import {
  calculateContinuationBackoffMs,
  isRetryableFetchError,
  type AntigravityApiRetryOptions,
} from "./fetch-with-retry.js";
import { logger } from "./logger.js";
import {
  trackFeature,
  reportFlagEvent,
  extractFlagReason,
  FLAG_PATTERNS,
  type FlagPattern,
} from "./telemetry.js";
import type { FlagEventData } from "./telemetry.js";

/**
 * Provider adapter for a request on a (possibly multi-provider) account.
 * The destination model decides the adapter: if the model is in the
 * Ollama catalog (tracked on the rotator), it goes through the Ollama
 * adapter; otherwise the account's primary provider is used. This avoids
 * the broken heuristic of relying on `:` in the model name (some Ollama
 * models like `minimax-m3`, `kimi-k3`, `glm-5.1` have no tag, and some
 * Google model aliases do).
 *
 * Ids a provider lists follow the Models page provider order (see
 * model-catalog.ts). The rotator is required only when it exposes
 * `getOllamaModels()`; test stubs that omit it fall back to the
 * credentials-only dispatch.
 */
export function providerAdapterForModel(
  account: AccountRuntime,
  model: string | undefined,
  rotator?: ModelCatalogSource,
  providerHint?: string,
): ProviderAdapter {
  const creds = account.config.credentials ?? [];
  if (providerHint && isKnownProvider(providerHint)) {
    return getProviderAdapter(providerHint);
  }
  if (model) {
    const context = {
      ollamaModels: new Set(rotator?.getOllamaModels?.() ?? []),
      codexModels: new Set(rotator?.getCodexModels?.() ?? []),
      agyModels: new Set(rotator?.getAgyModels?.() ?? []),
    };
    const effortRoutingKind = classifyEffortRoutingModel(model);
    if (effortRoutingKind && context.ollamaModels.has(model)) {
      proxyLogger.warn(
        `Effort routing ${effortRoutingKind} "${model}" matches a live Ollama model; live provider dispatch wins`,
      );
    }
    const routed = rotator ? routedProviderId(rotator, model) : null;
    if (routed) return getProviderAdapter(routed);
    const matched = findProviderForModel(model, context);
    if (matched) return matched;
  }
  if (creds.length > 0) {
    const providers = new Set(creds.map((c) => c.provider));
    if (providers.size === 1) {
      const soleProvider = Array.from(providers)[0];
      if (isKnownProvider(soleProvider)) {
        return getProviderAdapter(soleProvider);
      }
    }
  }
  const fallback = getProviderForAccount(account.config);
  return fallback.id === "openai-codex"
    ? getProviderAdapter(DEFAULT_PROVIDER)
    : fallback;
}

function routingModelKey(rotator: AccountRotator, model: string, providerId?: string): string {
  const resolver = (rotator as unknown as {
    resolveQuotaModelKeyForDisplay?: (value: string, provider?: string) => string | null;
  }).resolveQuotaModelKeyForDisplay;
  return resolver?.call(rotator, model, providerId) ?? resolveQuotaModelKey(model) ?? model;
}

function observedModelKey(
  rotator: AccountRotator,
  displayModel: string,
  effectiveModel?: string,
): string {
  const rule = getEffortRoutingRule(displayModel);
  const observedModel = effectiveModel && rule ? effectiveModel : displayModel;
  const resolver = (rotator as unknown as {
    resolveObservedModelKey?: (value: string) => string;
  }).resolveObservedModelKey;
  return (
    resolver?.call(rotator, observedModel) ??
    resolveDisplayModelKey(displayModel, effectiveModel)
  );
}
import { startVersionChecker, performSelfUpdate } from "./version-check.js";
import { startNotificationPoller } from "./notification-poller.js";
import {
  handleAnthropicMessages,
  handleGeminiGenerateContent,
  handleOpenAIChatCompletions,
  handlePlaygroundChatCompletions,
  handleOpenAIResponsesCancel,
  handleOpenAIResponsesCreate,
  handleOpenAIResponsesDelete,
  handleOpenAIResponsesInputItems,
  handleOpenAIResponsesRetrieve,
  handleOpenAIImagesGenerations,
  serveGeminiModels,
  serveOpenAIModels,
} from "./compat.js";
import {
  handleOpenAIAudioTranscriptions,
  handlePlaygroundAudioTranscriptions,
  handleAudioWebSocket,
  closeAllAudioWebSockets,
  WS_SHUTDOWN_CLOSE_GRACE_MS,
} from "./audio-transcription.js";
import { applyConfigDefaults } from "./account-store.js";
import {
  BARE_RESOURCE_EXHAUSTED_COOLDOWN_MS,
  classifyRateLimitReason,
  hasQuotaResetSignal,
  hasTransientBackendOverloadMarker,
  isAntigravityRetryableError,
  isModelCapacityExhaustedError,
  isRequestPayloadLimitError,
  parseAgyResetMs,
  parseRetryAfterMs,
  RESOURCE_EXHAUSTED_FALLBACK_MS,
} from "./rate-limit-parser.js";
import { authenticateVirtualKey, sendAuthErrorResponse } from "./key-auth.js";
import { logSpend } from "./spend-logger.js";
import { hashKey } from "./virtual-keys.js";
import { FIRST_EVENT_TIMEOUT_MS, resolveStreamTimeoutMs, STREAM_BACKPRESSURE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_MS, startSseKeepalive } from "./stream-guards.js";

const proxyLogger = logger.child("proxy");
const GENERIC_UPSTREAM_ERROR = "Upstream request failed";

// Twin to Antigravity model_api/common/continuation.NewStream (maxRetries = 3,
// maxContinuations = 32, idleTimeout = 600s via STREAM_IDLE_TIMEOUT_MS).
const DEFAULT_STREAM_RECOVERY_MAX_RETRIES = 3;
const MAX_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes max cooldown
const LARGE_CONTEXT_WARN_BYTES = 1 * 1024 * 1024;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Request aborted"));

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Request aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class PreFlushStreamError extends Error {
  constructor(cause: unknown) {
    super(`Upstream stream failed before response flush: ${formatError(cause)}`, {
      cause,
    });
    this.name = "PreFlushStreamError";
  }
}

function getStreamRecoveryMaxRetries(rotator: AccountRotator): number {
  const configured = rotator.getConfig?.().streamRecoveryMaxRetries;
  if (configured === undefined || !Number.isInteger(configured) || configured < 0) {
    return DEFAULT_STREAM_RECOVERY_MAX_RETRIES;
  }
  return configured;
}

type InlineAntigravityRetryConfig = Partial<
  Omit<AntigravityApiRetryOptions<ForwardedResponse>, "fn">
>;

function buildAntigravityApiRetryConfig(
  rotator: AccountRotator,
): InlineAntigravityRetryConfig | null {
  const cfg = rotator.getConfig?.();
  const override = cfg?.antigravityApiRetry;
  if (
    override?.enabled === false ||
    override?.maxRetries === 0 ||
    cfg?.streamRecoveryMaxRetries === 0
  ) {
    return null;
  }
  return override ? { ...override } : {};
}

function shouldUseInlineAntigravityApiRetry(
  rotator: AccountRotator,
  account: AccountRuntime,
  modelKey: string,
  providerId: string,
): boolean {
  if (providerId !== DEFAULT_PROVIDER) return false;
  const retryCfg = buildAntigravityApiRetryConfig(rotator);
  if (!retryCfg) return false;
  if (rotator.getConfig?.().antigravityApiRetry?.enabled === true) {
    return true;
  }
  if (typeof rotator.getAccountCount !== "function") {
    return false;
  }
  if (rotator.getAccountCount() <= 1) {
    return true;
  }
  const healthyCount = rotator.getFlagContext?.(account, modelKey)?.poolHealthyCount;
  return typeof healthyCount === "number" && healthyCount <= 1;
}

export interface RequestBody {
  project: string;
  model: string;
  request: unknown;
  requestType?: string;
  userAgent?: string;
  requestId?: string;
  displayModel?: string;
  /** Concrete model or effort alias before target selection; excludes the auto display label. */
  requestedModel?: string;
  /** Catalog id after effort routing, before upstream aliasing (Antigravity). */
  catalogModel?: string;
  providerId?: string;
  selectionMode?: "typesafe" | "deterministic" | "shadow" | "disabled";
  selectionConfidence?: number;
  selectionReason?: string;
  /** Internal flag: skip adding coding-assistant system prompt or <USER_REQUEST> wrapping (e.g. dedicated audio transcription). */
  preservePrompt?: boolean;
  [key: string]: unknown;
}

export interface ForwardedResponse {
  response: Response;
  endpoint: string;
  /**
   * Optional error Response captured after HTTP 200 SSE headers were already
   * flushed (e.g. an AGY unary 429/403 arriving after the pre-header grace window).
   */
  getDeferredErrorResponse?: () => Response | null;
}

export type BenchmarkResultStatus = "success" | "failed" | "skipped";

export interface BenchmarkResult {
  account: string;
  status: BenchmarkResultStatus;
  latencyMs: number | null;
  ttfbMs: number | null;
  outputTokens: number | null;
  tokensPerSecond: number | null;
  error?: string;
}

export interface BenchmarkSummary {
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  successRate: number;
  averageLatencyMs: number | null;
  averageTtfbMs: number | null;
  averageTokensPerSecond: number | null;
}

export interface RotationAttemptContext {
  account: AccountRuntime;
  label: string;
  modelKey: string;
  displayModelKey: string;
  requestId: string;
  requestStartMs: number;
  endpoint: string;
  retries: number;
  providerId?: string;
  requestedModel?: string;
  selectedModel?: string;
  selectionMode?: "typesafe" | "deterministic" | "shadow" | "disabled";
  selectionConfidence?: number;
  selectionReason?: string;
}

export type RotationOutcome<T> =
  | { ok: true; result: T; endpoint: string; context?: RotationAttemptContext }
  | {
      ok: false;
      status: number;
      errorText: string;
      retryAfterMs?: number;
      retrySameAccountOnly?: boolean;
      endpoint?: string;
      context?: RotationAttemptContext;
      totalMs?: number;
    };

/**
 * Discriminated union describing what should happen after inspecting an
 * upstream response. Used by both withRotation (which translates into a
 * RotationOutcome) and handleProxyRequest (which translates into HTTP) to
 * keep the status-code branching in one place.
 */
export type UpstreamAction =
  | {
      kind: "rate-limited";
      cooldownMs: number;
      providerResourceExhausted: boolean;
      /** A temporary refusal must preserve the reported quota. */
      transientRateLimit?: boolean;
      errorText: string;
      endpoint: string;
    }
  | { kind: "flagged-401"; errorText: string; endpoint: string }
  | { kind: "flagged-403"; errorText: string; endpoint: string }
  | { kind: "forbidden"; errorText: string; endpoint: string }
  | { kind: "not-found"; errorText: string; endpoint: string }
  | { kind: "bad-request"; errorText: string; endpoint: string }
  | { kind: "server-error-503"; errorText: string; endpoint: string }
  | {
      kind: "non-retryable-error";
      httpStatus: number;
      errorText: string;
      endpoint: string;
      reason: string;
    }
  | {
      kind: "rotate-on-5xx";
      httpStatus: number;
      errorText: string;
      endpoint: string;
    }
  | { kind: "success" };

/**
 * Inspect an upstream response and return a tag describing what to do next.
 * Shared between withRotation and handleProxyRequest so the status-code
 * classification logic lives in one place.
 */
export async function classifyUpstreamResponse(
  response: Response,
  endpoint: string,
  account: AccountRuntime,
  model: string,
  modelKey: string,
  providerId = DEFAULT_PROVIDER,
): Promise<UpstreamAction> {
  if (response.status === 429 || response.status === 402) {
    const errorText = await response.text().catch(() => "");
    if (isRequestPayloadLimitError(errorText)) {
      return {
        kind: "bad-request",
        errorText,
        endpoint,
      };
    }
    if (response.status === 429 && providerId === ANTIGRAVITY_AGY_PROVIDER_ID) {
      const resetMs = parseAgyResetMs(errorText);
      return {
        kind: "rate-limited",
        cooldownMs: resetMs ?? BARE_RESOURCE_EXHAUSTED_COOLDOWN_MS,
        providerResourceExhausted: resetMs !== null,
        transientRateLimit: resetMs === null,
        errorText,
        endpoint,
      };
    }
    if (providerId === DEFAULT_PROVIDER && isModelCapacityExhaustedError(errorText)) {
      return {
        kind: "rotate-on-5xx",
        httpStatus: response.status,
        errorText,
        endpoint,
      };
    }
    const rateLimitReason = classifyRateLimitReason(errorText, response.status);
    const providerResourceExhausted = rateLimitReason === "quota-exhausted";
    // A bare `RESOURCE_EXHAUSTED` (no reset delay/timestamp, no hard quota
    // marker) is a transient per-minute limit, not an exhausted account quota.
    // Applying the 30-minute fallback to it drains the whole pool.
    const transientRateLimit =
      providerResourceExhausted &&
      !hasQuotaResetSignal(errorText, response.headers);
    const cooldownMs = transientRateLimit
      ? BARE_RESOURCE_EXHAUSTED_COOLDOWN_MS
      : providerResourceExhausted
        ? providerId === DEFAULT_PROVIDER ||
            providerId === ANTIGRAVITY_AGY_PROVIDER_ID ||
            providerId === "openai-codex"
          ? parseRetryAfterMs(
              errorText,
              response.headers,
              RESOURCE_EXHAUSTED_FALLBACK_MS,
            )
          : RESOURCE_EXHAUSTED_FALLBACK_MS
        : capCooldown(parseRetryAfterMs(errorText, response.headers));
    return {
      kind: "rate-limited",
      cooldownMs,
      providerResourceExhausted,
      transientRateLimit,
      errorText,
      endpoint,
    };
  }

  if (response.status === 401) {
    const errorText = await response.text().catch(() => "");
    return { kind: "flagged-401", errorText, endpoint };
  }

  if (response.status === 403) {
    const errorText = await response.text().catch(() => "");
    if (
      isModelScopedForbidden(errorText, providerId, model) ||
      parseAntigravityValidationRequired(providerId, 403, errorText) !== null ||
      parseAntigravityLocationBlock(providerId, 403, errorText) !== null
    ) {
      // Verification and egress-region 403s are not account flags.
      return { kind: "forbidden", errorText, endpoint };
    }
    const lower = errorText.toLowerCase();
    const flagPatternsLocal = [
      "infring",
      "suspend",
      "abus",
      "terminat",
      "violat",
      "banned",
      "policy",
      "forbidden",
      "verif",
    ];
    const isFlagged = flagPatternsLocal.some((p) => lower.includes(p));
    if (isFlagged) {
      return { kind: "flagged-403", errorText, endpoint };
    }
    return { kind: "forbidden", errorText, endpoint };
  }

  if (response.status === 404) {
    const errorText = await response.text().catch(() => "");
    return { kind: "not-found", errorText, endpoint };
  }

  if (response.status === 400) {
    const errorText = await response.text().catch(() => "");
    return { kind: "bad-request", errorText, endpoint };
  }

  if (response.status === 503) {
    const errorText = await response.text().catch(() => "");
    // MODEL_CAPACITY_EXHAUSTED is a transient model-wide capacity spike, not a
    // permanent account error. Rotating accounts lets the next attempt land on
    // capacity that has recovered instead of failing the client immediately.
    if (providerId === DEFAULT_PROVIDER && isModelCapacityExhaustedError(errorText)) {
      return {
        kind: "rotate-on-5xx",
        httpStatus: 503,
        errorText,
        endpoint,
      };
    }
    return { kind: "server-error-503", errorText, endpoint };
  }

  if (response.status >= 500 || response.status === 408) {
    const errorText = await response.text().catch(() => "");
    if (providerId === DEFAULT_PROVIDER) {
      if (isModelCapacityExhaustedError(errorText)) {
        return {
          kind: "rotate-on-5xx",
          httpStatus: response.status,
          errorText,
          endpoint,
        };
      }
      if (response.status === 500 && !hasTransientBackendOverloadMarker(errorText)) {
        return {
          kind: "non-retryable-error",
          httpStatus: 500,
          errorText,
          endpoint,
          reason: "HTTP_500",
        };
      }
    }
    return {
      kind: "rotate-on-5xx",
      httpStatus: response.status,
      errorText,
      endpoint,
    };
  }

  if (response.status === 499) {
    const errorText = await response.text().catch(() => "");
    return {
      kind: "non-retryable-error",
      httpStatus: 499,
      errorText,
      endpoint,
      reason: "HTTP_499",
    };
  }
  if (response.status >= 400) {
    const errorText = await response.text().catch(() => "");
    return { kind: "bad-request", errorText, endpoint };
  }

  // Reference parameters to satisfy "all parameters are used" without changing behavior.
  void account;
  void model;
  void modelKey;
  return { kind: "success" };
}

function capCooldown(ms: number): number {
  return Math.min(ms, MAX_COOLDOWN_MS);
}

type UpstreamActionDecision =
  | { kind: "retry"; retryAccountId?: undefined }
  | { kind: "retry"; retryAccountId: string; backoffMs: number }
  | {
      kind: "fail";
      status: number;
      errorText: string;
      retryAfterMs?: number;
      endpoint?: string;
      context: RotationAttemptContext;
      totalMs: number;
      actionKind: Exclude<UpstreamAction["kind"], "success">;
      providerResourceExhausted?: boolean;
      retrySameAccountOnly?: boolean;
      noReplacementReason?: string;
    };

type UpstreamFailureDecision = Extract<UpstreamActionDecision, { kind: "fail" }>;
type UpstreamFailureExtra = Partial<
  Pick<
    UpstreamFailureDecision,
    | "retryAfterMs"
    | "endpoint"
    | "providerResourceExhausted"
    | "retrySameAccountOnly"
    | "noReplacementReason"
  >
>;

type UpstreamActionHandlerOptions = {
  action: Exclude<UpstreamAction, { kind: "success" }>;
  provider: ProviderAdapter;
  rotator: AccountRotator;
  account: AccountRuntime;
  credentialGeneration: string;
  model: string;
  modelKey: string;
  autoScope?: AutoAccountScope;
  label: string;
  context: RotationAttemptContext;
  logRequestEnd: (status: string | number, extra?: string) => void;
  rotateAndRelease: () => Promise<AccountRuntime | null>;
  canRetry: boolean;
  ranSingleAccountApiRetry?: boolean;
  writeLog: (message: string, level?: "info" | "warn" | "error") => void;
  recordFailureAttempt?: (statusCode: number) => void;
  /** Conversation fingerprint; a RESOURCE_EXHAUSTED wait holds it on this account. */
  conversationFingerprint?: string | null;
  conversationGuardStrict?: boolean;
};

function buildFailureDecision(
  options: UpstreamActionHandlerOptions,
  status: number,
  errorText: string,
  extra: UpstreamFailureExtra = {},
): UpstreamFailureDecision {
  return {
    kind: "fail",
    status,
    errorText,
    context: options.context,
    totalMs: Date.now() - options.context.requestStartMs,
    actionKind: options.action.kind,
    endpoint: "endpoint" in options.action ? options.action.endpoint : undefined,
    ...extra,
  };
}

function buildNoReplacementDecision(
  options: UpstreamActionHandlerOptions,
  reason: string,
): UpstreamFailureDecision {
  const retryAfterMs = options.rotator.getRetryAfterMs(
    options.model,
    options.provider.id,
    options.autoScope,
  );
  if (retryAfterMs > 0) {
    return buildFailureDecision(
      options,
      429,
      `All accounts cooling down or model circuit breaker active: ${reason}`,
      { retryAfterMs, noReplacementReason: reason },
    );
  }
  return buildFailureDecision(
    options,
    503,
    `All accounts exhausted or disabled: ${reason}`,
    { noReplacementReason: reason },
  );
}

function isModelScopedForbidden(errorText: string, providerId: string, model: string): boolean {
  if (isAntigravityAccountSanction(providerId, errorText)) return false;
  const kind = classifyAccessObservation(403, errorText, false, providerId, model);
  return kind === "entitlement" || kind === "client-restriction";
}

export { isAntigravityAccountSanction };

/**
 * A provider 403 takes only the failing provider credential out of rotation;
 * sibling provider credentials on the same account stay eligible. An
 * Antigravity ToS sanction quarantines only the Antigravity providers on the
 * account — siblings such as Codex keep serving.
 */
async function hasReplacementOrPendingSwitch(
  options: Pick<
    UpstreamActionHandlerOptions,
    "rotator" | "provider" | "model" | "rotateAndRelease" | "autoScope"
  >,
): Promise<{ ready: boolean; waitingForSwitchCooldown: boolean }> {
  const nextAccount = await options.rotateAndRelease();
  if (nextAccount) return { ready: true, waitingForSwitchCooldown: false };
  const waitingForSwitchCooldown = Boolean(
    options.rotator.hasPendingSwitchCooldown?.(
      options.model,
      options.provider.id,
      Date.now(),
      options.autoScope,
    ),
  );
  return { ready: waitingForSwitchCooldown, waitingForSwitchCooldown };
}

async function invalidateProviderAfterForbidden(
  options: UpstreamActionHandlerOptions,
  cause: "flagged" | "forbidden",
): Promise<UpstreamActionDecision> {
  const { action, provider, rotator, account, label, writeLog } = options;
  const errorText = "errorText" in action ? action.errorText : "";
  const accountSanction = parseAntigravityAccountSanction(provider.id, "generation", 403, errorText);
  if (accountSanction) {
    if (getCredentialGeneration(account, provider.id) === options.credentialGeneration) {
      await rotator.quarantineAccountAfterForbidden(account, accountSanction, provider.id);
    }
    return buildFailureDecision(options, 403, errorText);
  }
  const aiPolicyId = parseAntigravityAiPolicyRequired(provider.id, 403, errorText);
  const validationUrl = aiPolicyId === null ? parseAntigravityValidationRequired(provider.id, 403, errorText) : null;
  const locationBlock = aiPolicyId === null && validationUrl === null
    ? parseAntigravityLocationBlock(provider.id, 403, errorText)
    : null;
  if (aiPolicyId !== null) {
    rotator.markProviderInvalid(account, provider.id, antigravityAiPolicyReason(aiPolicyId));
  } else if (validationUrl !== null) {
    rotator.markProviderInvalid(account, provider.id, antigravityValidationRequiredReason(validationUrl));
  } else if (locationBlock !== null) {
    // Egress-region block: keep the credential and pause only this provider.
    rotator.setProviderCooldown(account, provider.id, ANTIGRAVITY_LOCATION_BLOCK_COOLDOWN_MS);
    writeLog(
      `[${label}] 403 ${locationBlock}: egress location rejected; ${provider.id} paused ${ANTIGRAVITY_LOCATION_BLOCK_COOLDOWN_MS / 60_000}m without invalidating the credential`,
      "warn",
    );
  } else {
    rotator.markProviderInvalid(
      account,
      provider.id,
      `Provider ${cause === "flagged" ? "flagged" : "rejected"} (403): ${errorText.slice(0, 300)}`,
    );
  }
  if (!options.canRetry) {
    return buildFailureDecision(options, 403, errorText);
  }
  const replacement = await hasReplacementOrPendingSwitch(options);
  if (!replacement.ready) {
    return buildNoReplacementDecision(
      options,
      locationBlock !== null
        ? `no replacement account remained after ${label} ${provider.id} was paused for 403 ${locationBlock}`
        : `no replacement account remained after ${label} ${provider.id} was invalidated with 403`,
    );
  }
  return { kind: "retry" };
}

function isAgyModelNotFoundError(providerId: string, errorText: string): boolean {
  return (
    providerId === ANTIGRAVITY_AGY_PROVIDER_ID &&
    /(?:unknown model key\b.*model not found|\bmodel not found\b)/i.test(errorText)
  );
}

async function handleUpstreamAccountAction(
  options: UpstreamActionHandlerOptions,
): Promise<UpstreamActionDecision> {
  const {
    action,
    provider,
    rotator,
    account,
    model,
    modelKey,
    label,
    logRequestEnd,
    writeLog,
    recordFailureAttempt,
  } = options;

  if (
    provider.id === "openai-codex" &&
    (action.kind === "flagged-401" ||
      action.kind === "flagged-403" ||
      action.kind === "forbidden")
  ) {
    const status = action.kind === "flagged-401" ? 401 : 403;
    const message = `Codex credential rejected (${status}); re-authentication required`;
    writeLog(`[${label}] ${message}`, "warn");
    rotator.markProviderInvalid(account, "openai-codex", message);
    logRequestEnd(status, `endpoint=${action.endpoint}`);
    if (!options.canRetry) return buildFailureDecision(options, status, message);
    const replacement = await hasReplacementOrPendingSwitch(options);
    if (replacement.ready) return { kind: "retry" };
    return buildNoReplacementDecision(options, `no replacement Codex account remained after ${label} was rejected`);
  }

  if (action.kind === "rate-limited") {
    recordFailureAttempt?.(429);
    if (provider.id === ANTIGRAVITY_AGY_PROVIDER_ID && action.transientRateLimit) {
      logRequestEnd(429, `transient=true endpoint=${action.endpoint}`);
      const next = options.canRetry ? `retrying the same account in ${action.cooldownMs / 1000}s` : "returning provider error";
      writeLog(`[${label}] AGY 429 without a reset time; ${next}. Error text: ${action.errorText.slice(0, 300)}`, "warn");
      if (!options.canRetry) {
        return buildFailureDecision(options, 429, action.errorText, {
          retryAfterMs: action.cooldownMs,
          retrySameAccountOnly: true,
        });
      }
      return { kind: "retry", backoffMs: action.cooldownMs, retryAccountId: getAccountIdentity(account) };
    }
    writeLog(
      `[${label}] 429 rate limited${action.providerResourceExhausted ? " (RESOURCE_EXHAUSTED)" : ""}, cooldown ${Math.ceil(action.cooldownMs / 1000)}s. Error text: ${action.errorText.slice(0, 300)}`,
      "warn",
    );
    rotator.markExhausted(
      account,
      model,
      action.cooldownMs,
      action.errorText.slice(0, 300),
      { zeroQuotaDisplay: !action.transientRateLimit, providerId: provider.id },
    );
    rotator.recordProvider429(
      account,
      model,
      action.cooldownMs,
      action.providerResourceExhausted,
      provider.id,
    );
    logRequestEnd(
      429,
      `cooldownMs=${action.cooldownMs}${action.providerResourceExhausted ? " resourceExhausted=true" : ""} endpoint=${action.endpoint}`,
    );

    if (
      action.providerResourceExhausted &&
      options.conversationFingerprint &&
      options.conversationGuardStrict
    ) {
      // The client compacts the session and retries; the new history is checked
      // against the account that served the conversation before.
      rotator.linkConversation(options.conversationFingerprint, account.config.email);
      writeLog(
        `[${label}] RESOURCE_EXHAUSTED: conversation linked to ${label}; client must compact the session`,
        "warn",
      );
      // No retryAfterMs: the client compacts and retries at once; Google's wait is not forwarded.
      return buildFailureDecision(options, 409, COMPACT_SESSION_REQUIRED, {
        providerResourceExhausted: true,
      });
    }

    const shouldRetryProviderRateLimit =
      provider.id === "openai-codex" ||
      provider.id === "opencode-zen" ||
      action.providerResourceExhausted ||
      Boolean(options.ranSingleAccountApiRetry);
    if (
      shouldRetryProviderRateLimit &&
      options.canRetry &&
      provider.shouldRetryOnQuotaExhaustion(account, model, action.errorText)
    ) {
      // The switch wait can outlast a short quota reset.
      if (provider.id === ANTIGRAVITY_AGY_PROVIDER_ID && options.autoScope) {
        (options.autoScope.throttledAccountIds ??= new Set()).add(getAccountIdentity(account));
      }
      const replacement = await hasReplacementOrPendingSwitch(options);
      if (replacement.ready) {
        writeLog(
          `[${label}] ${action.providerResourceExhausted ? "RESOURCE_EXHAUSTED" : "429 retries exhausted"} on ${label}; rotating to the next eligible account${replacement.waitingForSwitchCooldown ? " (waiting for switch cooldown)" : ""}`,
          "warn",
        );
        return { kind: "retry" };
      }
      writeLog(
        `[${label}] RESOURCE_EXHAUSTED has no eligible replacement account; returning the provider error`,
        "warn",
      );
    }

    const poolRetryAfterMs =
      rotator.getRetryAfterMs?.(model, provider.id, options.autoScope) ?? 0;
    const effectiveRetryAfterMs =
      poolRetryAfterMs > 0 ? Math.min(action.cooldownMs, poolRetryAfterMs) : action.cooldownMs;
    return buildFailureDecision(options, 429, action.errorText, {
      retryAfterMs: effectiveRetryAfterMs,
      providerResourceExhausted: action.providerResourceExhausted,
    });
  }

  if (action.kind === "flagged-401") {
    writeLog(
      `[${label}] BLOCKED (401): ${action.errorText.slice(0, 200)}`,
      "error",
    );
    const lower401 = action.errorText.toLowerCase();
    const matched401 = FLAG_PATTERNS.filter((p) => lower401.includes(p));
    const ctx401 = rotator.getFlagContext(account, modelKey);
    reportFlagEvent({
      flagHttpStatus: 401,
      ...extractFlagReason(action.errorText),
      flagPatternsMatched:
        matched401.length > 0 ? matched401 : ["blocked_401" as FlagPattern],
      model: modelKey,
      timerType: ctx401.timerType as FlagEventData["timerType"],
      accountQuotaPercent: ctx401.accountQuotaPercent,
      wasProAccount: ctx401.wasProAccount,
      accountTotalRequests: account.totalRequests,
      accountRequestsLastHour: ctx401.accountRequestsLastHour,
      accountConcurrentAtFlag: account.inFlightRequests,
      poolSize: ctx401.poolSize,
      poolHealthyCount: ctx401.poolHealthyCount,
      protectivePauseTriggered: false,
      uptimeSeconds: ctx401.uptimeSeconds,
      timeSinceLastFlagSeconds: -1,
    });
    // Provider-scoped invalidation: only the failing provider is taken
    // out of rotation; sibling providers on the same account remain active.
    rotator.markProviderInvalid(
      account,
      provider.id,
      `Provider credential rejected (401): ${action.errorText.slice(0, 300)}`,
    );
    logRequestEnd(401, `endpoint=${action.endpoint}`);
    if (!options.canRetry) {
      return buildFailureDecision(options, 401, action.errorText);
    }
    const replacement = await hasReplacementOrPendingSwitch(options);
    if (!replacement.ready) {
      return buildNoReplacementDecision(
        options,
        `no replacement account remained after ${label} provider was invalidated with 401`,
      );
    }
    return { kind: "retry" };
  }

  if (action.kind === "flagged-403") {
    if (isModelScopedForbidden(action.errorText, provider.id, model)) {
      writeLog(`[${label}] 403: ${action.errorText.slice(0, 200)}`, "warn");
      logRequestEnd(403, `endpoint=${action.endpoint}`);
      return buildFailureDecision(options, 403, action.errorText);
    }
    writeLog(`[${label}] FLAGGED: ${action.errorText.slice(0, 200)}`, "error");
    recordFailureAttempt?.(403);
    logRequestEnd(403, `endpoint=${action.endpoint}`);
    const lower = action.errorText.toLowerCase();
    const matchedPatterns = FLAG_PATTERNS.filter((p) => lower.includes(p));
    const ctx403 = rotator.getFlagContext(account, modelKey);
    reportFlagEvent({
      flagHttpStatus: 403,
      ...extractFlagReason(action.errorText),
      flagPatternsMatched: matchedPatterns,
      model: modelKey,
      timerType: ctx403.timerType as FlagEventData["timerType"],
      accountQuotaPercent: ctx403.accountQuotaPercent,
      wasProAccount: ctx403.wasProAccount,
      accountTotalRequests: account.totalRequests,
      accountRequestsLastHour: ctx403.accountRequestsLastHour,
      accountConcurrentAtFlag: account.inFlightRequests,
      poolSize: ctx403.poolSize,
      poolHealthyCount: ctx403.poolHealthyCount,
      protectivePauseTriggered: false,
      uptimeSeconds: ctx403.uptimeSeconds,
      timeSinceLastFlagSeconds: -1,
    });
    return invalidateProviderAfterForbidden(options, "flagged");
  }

  if (action.kind === "forbidden") {
    writeLog(`[${label}] 403: ${action.errorText.slice(0, 200)}`, "warn");
    logRequestEnd(403, `endpoint=${action.endpoint}`);
    // Plan/entitlement 403s concern one model, not the account; access
    // evidence already excludes the account for that model.
    if (isModelScopedForbidden(action.errorText, provider.id, model)) {
      return buildFailureDecision(options, 403, action.errorText);
    }
    return invalidateProviderAfterForbidden(options, "forbidden");
  }

  if (action.kind === "not-found") {
    writeLog(
      `[${label}] 404 from ${action.endpoint}: ${action.errorText.slice(0, 200)}`,
      "warn",
    );
    logRequestEnd(404, `endpoint=${action.endpoint}`);
    return buildFailureDecision(options, 404, action.errorText);
  }

  if (action.kind === "bad-request") {
    writeLog(
      `[${label}] 400 Bad Request from ${action.endpoint}: ${action.errorText.slice(0, 500)}`,
      "warn",
    );
    logRequestEnd(400, `endpoint=${action.endpoint}`);
    return buildFailureDecision(options, 400, action.errorText);
  }

  if (action.kind === "non-retryable-error") {
    writeLog(
      `[${label}] Aborting non-retryable upstream error (${action.reason}, HTTP ${action.httpStatus}): ${action.errorText.slice(0, 200)}`,
      "warn",
    );
    recordFailureAttempt?.(action.httpStatus);
    logRequestEnd(action.httpStatus, `endpoint=${action.endpoint}`);
    if (action.reason !== "HTTP_499") {
      rotator.markError(
        account,
        `${action.httpStatus}: ${action.errorText.slice(0, 200)}`,
      );
    }
    return buildFailureDecision(options, action.httpStatus, action.errorText);
  }

  if (action.kind === "server-error-503") {
    writeLog(
      `[${label}] Server error 503: ${action.errorText.slice(0, 200)}`,
      "warn",
    );
    recordFailureAttempt?.(503);
    logRequestEnd(503, `endpoint=${action.endpoint}`);
    rotator.markError(account, `503: ${action.errorText.slice(0, 200)}`);
    if (!options.canRetry) {
      return buildFailureDecision(options, 503, action.errorText);
    }
    const replacement = await hasReplacementOrPendingSwitch(options);
    if (!replacement.ready) {
      return buildNoReplacementDecision(
        options,
        `no replacement account remained after ${label} failed with 503`,
      );
    }
    return { kind: "retry" };
  }

  writeLog(
    `[${label}] Server error ${action.httpStatus}: ${action.errorText.slice(0, 200)}`,
    "warn",
  );
  recordFailureAttempt?.(action.httpStatus);
  logRequestEnd(action.httpStatus, `endpoint=${action.endpoint}`);
  const agyModelNotFound = isAgyModelNotFoundError(provider.id, action.errorText);
  if (agyModelNotFound) {
    rotator.markAccountModelUnavailable?.(account, provider.id, model);
    if (!options.canRetry) {
      return buildFailureDecision(options, action.httpStatus, action.errorText);
    }
    const replacement = await hasReplacementOrPendingSwitch(options);
    if (replacement.ready) {
      return { kind: "retry" };
    }
    return buildNoReplacementDecision(
      options,
      `no account with model '${model}' remained after ${label} returned model not found`,
    );
  }
  // MODEL_CAPACITY_EXHAUSTED is model-wide, not an account fault: marking the
  // error would disable healthy accounts after 5 consecutive capacity spikes.
  const modelCapacityExhausted = isModelCapacityExhaustedError(action.errorText);
  if (!modelCapacityExhausted) {
    rotator.markError(
      account,
      `${action.httpStatus}: ${action.errorText.slice(0, 200)}`,
    );
  }
  if (
    modelCapacityExhausted &&
    options.conversationFingerprint &&
    options.conversationGuardStrict
  ) {
    // Conversation guard: never replay the same history on another account.
    rotator.linkConversation(options.conversationFingerprint, account.config.email);
    writeLog(
      `[${label}] MODEL_CAPACITY_EXHAUSTED: conversation kept on ${label}; not rotating`,
      "warn",
    );
    return buildFailureDecision(options, action.httpStatus, action.errorText);
  }
  if (!options.canRetry) {
    return buildFailureDecision(options, action.httpStatus, action.errorText);
  }
  const replacement = await hasReplacementOrPendingSwitch(options);
  if (!replacement.ready) {
    return buildNoReplacementDecision(
      options,
      `no replacement account remained after ${label} failed with ${action.httpStatus}`,
    );
  }
  return { kind: "retry" };
}

function resolveDeferredUpstreamErrorResponse(
  forwarded: ForwardedResponse | undefined,
  err?: unknown,
): Response | null {
  const deferred = forwarded?.getDeferredErrorResponse?.() ?? null;
  if (deferred) return deferred;
  const rootErr = err instanceof PreFlushStreamError && err.cause !== undefined ? err.cause : err;
  if (rootErr instanceof AgyRpcError) {
    return mapRpcErrorToResponse(rootErr);
  }
  return null;
}

async function processDeferredUpstreamError(params: {
  deferredResponse: Response;
  endpoint: string;
  provider: ProviderAdapter;
  rotator: AccountRotator;
  account: AccountRuntime;
  credentialGeneration: string;
  model: string;
  modelKey: string;
  autoScope?: AutoAccountScope;
  label: string;
  context: RotationAttemptContext;
  originalHeaders: Record<string, string>;
  logRequestEnd: (status: string | number, extra?: string) => void;
  rotateAndRelease: () => Promise<AccountRuntime | null>;
  canRetry: boolean;
  ranSingleAccountApiRetry: boolean;
  writeLog: (message: string, level?: "info" | "warn" | "error") => void;
  recordFailureAttempt?: (statusCode: number) => void;
  conversationFingerprint?: string | null;
  conversationGuardStrict?: boolean;
}): Promise<UpstreamActionDecision | null> {
  const action = await classifyUpstreamResponse(
    params.deferredResponse.clone(),
    params.endpoint,
    params.account,
    params.model,
    params.modelKey,
    params.provider.id,
  );
  if (action.kind === "success") return null;
  observeAccessAttempt(
    params.account.config,
    params.provider.id,
    params.model,
    params.originalHeaders,
    params.deferredResponse.status,
    action.errorText,
  );
  return handleUpstreamAccountAction({
    action,
    provider: params.provider,
    rotator: params.rotator,
    account: params.account,
    credentialGeneration: params.credentialGeneration,
    model: params.model,
    modelKey: params.modelKey,
    autoScope: params.autoScope,
    label: params.label,
    context: params.context,
    logRequestEnd: params.logRequestEnd,
    rotateAndRelease: params.rotateAndRelease,
    canRetry: params.canRetry,
    ranSingleAccountApiRetry: params.ranSingleAccountApiRetry,
    writeLog: params.writeLog,
    recordFailureAttempt: params.recordFailureAttempt,
    conversationFingerprint: params.conversationFingerprint,
    conversationGuardStrict: params.conversationGuardStrict,
  });
}

function failureDecisionToOutcome<T>(
  decision: UpstreamFailureDecision,
): RotationOutcome<T> {
  return {
    ok: false,
    status: decision.status,
    errorText: decision.errorText,
    retryAfterMs: decision.retryAfterMs,
    retrySameAccountOnly: decision.retrySameAccountOnly,
    endpoint: decision.endpoint,
    context: decision.context,
    totalMs: decision.totalMs,
  };
}

function formatError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause;
  if (cause && typeof cause === "object") {
    const code = "code" in cause ? String(cause.code) : null;
    const message = "message" in cause ? String(cause.message) : null;
    if (code || message) {
      return `${err.name}: ${err.message} (${[code, message].filter(Boolean).join(": ")})`;
    }
  }
  return `${err.name}: ${err.message}`;
}

function isFetchTransportError(err: unknown): boolean {
  if (err instanceof PreFlushStreamError) return true;
  if (err instanceof TypeError && /^(fetch failed|terminated)$/i.test(err.message)) {
    return true;
  }
  if (err && typeof err === "object" && "code" in err) {
    return ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET"].includes(
      String(err.code),
    );
  }
  return false;
}

async function readJsonRequest(req: IncomingMessage): Promise<unknown> {
  const body = await readLimitedBody(req);
  return body.length === 0 ? {} : JSON.parse(body.toString("utf-8"));
}

async function streamResponseBody(
  body: Response["body"],
  req: IncomingMessage,
  res: ServerResponse,
  label: string,
  proxyLog: (msg: string, level?: "info" | "warn" | "error") => void,
  responseStatus: number,
  responseHeaders: Record<string, string>,
  accumulator: StreamAccumulator = new SseEventAccumulator(),
  keepaliveIntervalMs?: number,
  firstEventTimeoutMs?: number,
): Promise<{
  inputTokens: number;
  outputTokens: number;
  firstByteMs: number;
  responseText?: string;
  streamError?: string;
} | null> {
  if (!body) {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(responseStatus, responseHeaders);
    }
    return null;
  }

  const nodeStream = Readable.fromWeb(
    body as import("node:stream/web").ReadableStream,
  );
  const eventAccumulator = accumulator;
  let firstUsage: { inputTokens: number; outputTokens: number } | null = null;
  let streamError: string | undefined;
  const streamStartMs = Date.now();
  let firstByteMs = 0;
  let hasForwardedBytes = false;

  const usage = await new Promise<{
    inputTokens: number;
    outputTokens: number;
    firstByteMs: number;
    responseText?: string;
    streamError?: string;
  } | null>((resolve, reject) => {
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let backpressureTimer: ReturnType<typeof setTimeout> | null = null;
    let waitingForDrain = false;
    let stopKeepalive = (): void => {};

    const contentType =
      Object.entries(responseHeaders).find(
        ([key]) => key.toLowerCase() === "content-type",
      )?.[1] ?? "";
    const isSse = contentType.toLowerCase().includes("text/event-stream");
    const ensureHeadersSent = (flush = false): void => {
      if (!res.headersSent && !res.destroyed && !res.writableEnded) {
        res.writeHead(responseStatus, responseHeaders);
        if (flush) res.flushHeaders?.();
      }
    };
    if (isSse && !res.destroyed && !res.writableEnded) {
      stopKeepalive = startSseKeepalive(res, keepaliveIntervalMs, () => {
        ensureHeadersSent(true);
      });
    }

    const cleanup = (): void => {
      stopKeepalive();
      if (idleTimer) clearTimeout(idleTimer);
      if (backpressureTimer) clearTimeout(backpressureTimer);
      nodeStream.off("data", onData);
      nodeStream.off("end", onEnd);
      nodeStream.off("error", onError);
      nodeStream.off("close", onClose);
      req.off("close", onClientClose);
      res.off("close", onResponseClose);
      res.off("error", onResponseError);
      res.off("drain", onDrain);
      waitingForDrain = false;
    };

    const finish = (reason?: string): void => {
      if (settled) return;
      settled = true;
      if (reason) proxyLog(`[${label}] Stream closed: ${reason}`, "warn");
      cleanup();
      // Drain any partial event that didn't end with \n\n
      if (!firstUsage) firstUsage = eventAccumulator.final();
      if (firstUsage || streamError) {
        resolve({
          ...(firstUsage || { inputTokens: 0, outputTokens: 0 }),
          firstByteMs,
          responseText: eventAccumulator.getText(),
          streamError,
        });
      } else {
        resolve(null);
      }
    };

    const failBeforeFlush = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new PreFlushStreamError(err));
    };

    const emitStreamError = (err: unknown): void => {
      streamError = formatError(err).slice(0, 200);
      if (res.destroyed || res.writableEnded) return;
      res.write(
        `data: ${JSON.stringify({ error: { code: 502, status: "BAD_GATEWAY", message: streamError } })}\n\n`,
      );
    };

    const onDrain = (): void => {
      if (!waitingForDrain) return;
      waitingForDrain = false;
      if (backpressureTimer) clearTimeout(backpressureTimer);
      backpressureTimer = null;
      if (!settled && !nodeStream.destroyed) nodeStream.resume();
    };

    const pauseForBackpressure = (): void => {
      if (waitingForDrain || settled) return;
      waitingForDrain = true;
      nodeStream.pause();
      backpressureTimer = setTimeout(() => {
        backpressureTimer = null;
        if (!waitingForDrain || settled) return;
        const error = new Error(
          `client backpressure timeout after ${Math.round(STREAM_BACKPRESSURE_TIMEOUT_MS / 1000)}s`,
        );
        emitStreamError(error);
        finish(error.message);
        if (!nodeStream.destroyed) nodeStream.destroy();
      }, STREAM_BACKPRESSURE_TIMEOUT_MS);
      res.once("drain", onDrain);
    };

    const resetIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      // Before the first upstream byte the request is bounded by a shorter
      // first-event timeout; after that the 600s stream idle timeout applies.
      const waitingForFirstEvent = firstByteMs === 0;
      const timeoutMs = resolveStreamTimeoutMs(
        !waitingForFirstEvent,
        firstEventTimeoutMs,
        STREAM_IDLE_TIMEOUT_MS,
      );
      idleTimer = setTimeout(() => {
        const error = new Error(
          timeoutMs === STREAM_IDLE_TIMEOUT_MS
            ? `idle timeout after ${Math.round(timeoutMs / 1000)}s`
            : `first event timeout after ${Math.round(timeoutMs / 1000)}s`,
        );
        if (!hasForwardedBytes && !res.headersSent) {
          failBeforeFlush(error);
        } else {
          emitStreamError(error);
          finish(error.message);
        }
        if (!nodeStream.destroyed) nodeStream.destroy();
      }, timeoutMs);
    };

    const onData = (chunk: Buffer): void => {
      if (firstByteMs === 0) firstByteMs = Date.now() - streamStartMs;
      resetIdleTimer();
      // Forward to client immediately (real-time streaming preserved)
      if (!res.destroyed && !res.writableEnded) {
        ensureHeadersSent(false);
        hasForwardedBytes = true;
        if (!res.write(chunk)) pauseForBackpressure();
      }
      // Extract usage from any newly-completed SSE events
      if (!firstUsage) {
        const usage = eventAccumulator.append(chunk.toString());
        if (usage) firstUsage = usage;
      }
    };
    const onEnd = (): void => {
      ensureHeadersSent(false);
      finish();
    };
    const onError = (err: Error): void => {
      if (!hasForwardedBytes && !res.headersSent) {
        failBeforeFlush(err);
      } else {
        emitStreamError(err);
        finish(String(err));
      }
    };
    const onClose = (): void => {
      if (!hasForwardedBytes && !res.headersSent) {
        failBeforeFlush(new Error("upstream stream closed before response data"));
      } else {
        emitStreamError(new Error("upstream stream closed before response completion"));
        finish();
      }
    };
    // req.aborted is deprecated and unreliable since Node 18+.
    // req.on("close") is the correct signal for client disconnect in Node 22.
    const onClientClose = (): void => {
      // Always destroy when the client disconnects — regardless of writableEnded.
      // The upstream stream from Google may still be open even if res finished writing,
      // which would leave the account stuck in-flight until the idle timeout.
      if (!settled) {
        nodeStream.destroy();
        finish("client closed connection");
      }
    };
    const onResponseClose = (): void => {
      if (!settled) {
        nodeStream.destroy();
        finish("response closed before completion");
      }
    };
    const onResponseError = (err: Error): void => {
      nodeStream.destroy(err);
      finish(String(err));
    };

    nodeStream.on("data", onData);
    nodeStream.once("end", onEnd);
    nodeStream.once("error", onError);
    nodeStream.once("close", onClose);
    req.once("close", onClientClose);
    res.once("close", onResponseClose);
    res.once("error", onResponseError);
    resetIdleTimer();
  });

  if (!res.headersSent && !res.destroyed) {
    res.writeHead(responseStatus, responseHeaders);
  }

  return usage;
}function benchmarkFailure(
  account: AccountRuntime,
  startedAt: number,
  error: string,
  ttfbMs: number | null = null,
): BenchmarkResult {
  return {
    account: maskAccountLabel(account.config.label || account.config.email),
    status: "failed",
    latencyMs: Date.now() - startedAt,
    ttfbMs,
    outputTokens: null,
    tokensPerSecond: null,
    error: error.slice(0, 240),
  };
}

export async function benchmarkAccount(
  rotator: AccountRotator,
  account: AccountRuntime,
  sharedSignal?: AbortSignal,
): Promise<BenchmarkResult> {
  const label = maskAccountLabel(account.config.label || account.config.email);
  const startedAt = Date.now();
  const maxConcurrent = Math.max(
    1,
    rotator.getConfig().maxConcurrentRequestsPerAccount ?? 5,
  );
  if (account.inFlightRequests >= maxConcurrent) {
    return {
      account: label,
      status: "skipped",
      latencyMs: null,
      ttfbMs: null,
      outputTokens: null,
      tokensPerSecond: null,
      error: "Account already has the maximum number of in-flight requests",
    };
  }

  const benchmarkProvider = getProviderForAccount(account.config);
  const benchmarkSpec = benchmarkProvider.getBenchmark(account);
  const turnedOff = (): boolean =>
    Boolean(rotator.isProviderOffForAccount?.(account, benchmarkProvider.id)) ||
    isProviderModelOff(rotator, benchmarkProvider.id, benchmarkSpec.body.model);
  const turnedOffResult: BenchmarkResult = {
    account: label,
    status: "skipped",
    latencyMs: null,
    ttfbMs: null,
    outputTokens: null,
    tokensPerSecond: null,
    error: `${benchmarkProvider.displayName} is turned off on the Models page`,
  };
  const unavailable = (): boolean => account.disabled || account.flagged || Boolean(account.invalidProviders?.[benchmarkProvider.id]);
  const unavailableResult: BenchmarkResult = { ...turnedOffResult, error: "Account or credential is unavailable" };
  if (unavailable()) return unavailableResult;
  if (turnedOff()) return turnedOffResult;
  rotator.startRequest(account, benchmarkSpec.body.model, benchmarkProvider.id);
  const timeoutController = new AbortController();
  const timeout = setTimeout(
    () => timeoutController.abort(new Error("Benchmark timeout")),
    GOOGLE_BENCHMARK_CONSTANTS.timeoutMs,
  );
  const signal = sharedSignal
    ? AbortSignal.any([timeoutController.signal, sharedSignal])
    : timeoutController.signal;
  let ttfbMs: number | null = null;

  try {
    await rotator.ensureValidToken(account, benchmarkProvider.id);
    await rotator.ensureProviderSession?.(account, benchmarkProvider.id, signal);
    if (account.flagged) {
      return benchmarkFailure(account, startedAt, account.lastError || "Account quarantined", ttfbMs);
    }
    if (unavailable()) return unavailableResult;
    if (turnedOff()) return turnedOffResult;
    signal.throwIfAborted();
    const generation = getCredentialGeneration(account, benchmarkProvider.id);
    const forwarded = await benchmarkProvider.forwardRequest(account, benchmarkSpec.body, {}, signal, { apiRetry: false });
    ttfbMs = Date.now() - startedAt;
    const raw = await forwarded.response.text();
    const latencyMs = Date.now() - startedAt;
    if (!forwarded.response.ok) {
      const sanction = parseAntigravityAccountSanction(benchmarkProvider.id, "benchmark", forwarded.response.status, raw);
      if (sanction && getCredentialGeneration(account, benchmarkProvider.id) === generation) {
        await rotator.quarantineAccountAfterForbidden(account, sanction, benchmarkProvider.id);
      }
      return benchmarkFailure(
        account,
        startedAt,
        sanction ? antigravityQuarantineReason(sanction.operation) : `HTTP ${forwarded.response.status}: ${raw || forwarded.response.statusText}`,
        ttfbMs,
      );
    }

    const usage = benchmarkSpec.parseUsage(raw);
    const outputTokens = usage?.outputTokens ?? Math.max(1, Math.ceil(raw.length / 4));
    return {
      account: label,
      status: "success",
      latencyMs,
      ttfbMs,
      outputTokens,
      tokensPerSecond: outputTokens / Math.max(latencyMs / 1000, 0.001),
    };
  } catch (err) {
    return benchmarkFailure(account, startedAt, formatError(err), ttfbMs);
  } finally {
    clearTimeout(timeout);
    rotator.finishRequest(account, benchmarkSpec.body.model, benchmarkProvider.id);
  }
}

function averageBenchmarkMetric(
  results: BenchmarkResult[],
  metric: "latencyMs" | "ttfbMs" | "tokensPerSecond",
): number | null {
  const values = results
    .filter((result) => result.status === "success")
    .map((result) => result[metric])
    .filter((value): value is number => value !== null);
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function summarizeBenchmarkResults(
  results: BenchmarkResult[],
): BenchmarkSummary {
  const succeeded = results.filter((result) => result.status === "success").length;
  const failed = results.filter((result) => result.status === "failed").length;
  const skipped = results.filter((result) => result.status === "skipped").length;
  return {
    total: results.length,
    succeeded,
    failed,
    skipped,
    successRate: results.length > 0 ? (succeeded / results.length) * 100 : 0,
    averageLatencyMs: averageBenchmarkMetric(results, "latencyMs"),
    averageTtfbMs: averageBenchmarkMetric(results, "ttfbMs"),
    averageTokensPerSecond: averageBenchmarkMetric(results, "tokensPerSecond"),
  };
}

function sortBenchmarkResults(results: BenchmarkResult[]): BenchmarkResult[] {
  const rank: Record<BenchmarkResultStatus, number> = {
    success: 0,
    failed: 1,
    skipped: 2,
  };
  return results.sort((a, b) => {
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
    if (a.status === "success" && b.status === "success") {
      return (b.tokensPerSecond ?? 0) - (a.tokensPerSecond ?? 0);
    }
    return a.account.localeCompare(b.account);
  });
}

function writeBenchmarkEvent(
  res: ServerResponse,
  payload: Record<string, unknown>,
): boolean {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

export async function serveBenchmarkApi(
  res: ServerResponse,
  rotator: AccountRotator,
): Promise<void> {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": benchmark\n\n");

  const accounts = rotator.getBenchmarkAccounts();
  const clientController = new AbortController();
  const onClose = (): void => clientController.abort();
  res.once("close", onClose);
  const results: BenchmarkResult[] = [];

  try {
    writeBenchmarkEvent(res, {
      type: "start",
      total: accounts.length,
      model: GOOGLE_BENCHMARK_CONSTANTS.model,
    });
    await Promise.all(
      accounts.map(async (account) => {
        const result = await benchmarkAccount(
          rotator,
          account,
          clientController.signal,
        );
        results.push(result);
        writeBenchmarkEvent(res, {
          type: "progress",
          completed: results.length,
          total: accounts.length,
          result,
        });
      }),
    );
    const sortedResults = sortBenchmarkResults(results);
    writeBenchmarkEvent(res, {
      type: "complete",
      summary: summarizeBenchmarkResults(sortedResults),
      results: sortedResults,
    });
  } catch (err) {
    const details = formatError(err);
    proxyLogger.error(`Benchmark failed: ${details}`);
    writeBenchmarkEvent(res, {
      type: "error",
      error: "Benchmark failed",
    });
  } finally {
    res.off("close", onClose);
    if (!res.writableEnded) res.end();
  }
}

export async function withRotation<T>(
  rotator: AccountRotator,
  model: string,
  originalHeaders: Record<string, string>,
  body: RequestBody,
  onSuccess: (
    response: Response,
    context: RotationAttemptContext,
  ) => Promise<T>,
  signal?: AbortSignal,
  options?: { autoRecovery?: boolean; conversationFingerprint?: string | null },
): Promise<RotationOutcome<T>> {
  // Keep the admission pool and wire protocol stable across async waits and
  // retries, even if provider order or switches change while the request waits.
  const providerId = body.providerId ?? routedProviderId(rotator, model) ?? findProviderForModel(model, {
    ollamaModels: new Set(rotator.getOllamaModels?.() ?? []),
    codexModels: new Set(rotator.getCodexModels?.() ?? []),
    agyModels: new Set(rotator.getAgyModels?.() ?? []),
  })?.id;
  const policyModel = requiresAntigravityAccessPolicy(model) || body.displayModel?.toLowerCase() === "auto"
    ? model
    : body.catalogModel ?? model;
  const autoScope: AutoAccountScope | undefined = providerId && (body.displayModel?.toLowerCase() === "auto" ||
    providerId === ANTIGRAVITY_AGY_PROVIDER_ID ||
    (providerId === DEFAULT_PROVIDER && requiresAntigravityAccessPolicy(policyModel)))
    ? { providerId, modelId: policyModel }
    : undefined;
  const modelQuotaFamily = resolveQuotaModelKey(model) ??
    resolveQuotaModelKey(applyModelAlias(model));
  if (
    (providerId === DEFAULT_PROVIDER ||
      (!providerId && (modelQuotaFamily === "claude" || modelQuotaFamily === "gemini" || modelQuotaFamily === "gemini-image" ||
        dynamicCatalog.wasDiscovered(model) || dynamicCatalog.wasDiscovered(applyModelAlias(model))))) &&
    !isDynamicallyAvailableAntigravityModel(model)
  ) {
    return {
      ok: false,
      status: 404,
      errorText: `Model '${body.displayModel || model}' is not available in the active Antigravity model catalog`,
    };
  }
  const requestIsOff = (selectedProviderId = providerId): boolean => isRequestOff(rotator, {
    model,
    requestedModel: body.requestedModel,
    catalogModel: body.catalogModel,
    providerId: selectedProviderId,
  });
  const modelOffOutcome = (): RotationOutcome<T> => ({
    ok: false,
    status: 404,
    errorText: modelOffMessage(body.displayModel || model),
  });
  const sendNoAccountsAvailable = (
    reason: string,
    context?: RotationAttemptContext,
  ): RotationOutcome<T> => {
    log(`[${model}] No healthy account available: ${reason}`, rotator, "warn");
    const retryAfterMs = rotator.getRetryAfterMs(model, providerId, autoScope);
    const contextFields = context
      ? { context, totalMs: Date.now() - context.requestStartMs }
      : {};
    if (retryAfterMs > 0) {
      return {
        ok: false,
        status: 429,
        errorText: `All accounts cooling down or model circuit breaker active: ${reason}`,
        retryAfterMs,
        ...contextFields,
      };
    }
    return {
      ok: false,
      status: 503,
      errorText: `All accounts exhausted or disabled: ${reason}`,
      ...contextFields,
    };
  };

  const maxRetries = getStreamRecoveryMaxRetries(rotator);
  const maxAttempts = maxRetries + 1;
  const apiRetriedAccounts = new Set<string>();
  let forceSingleAccountApiRetry = false;
  let extraSingleAccountRetries = 0;
  let retryAccountId: string | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (requestIsOff()) return modelOffOutcome();
    const admissionStartedMs = Date.now();
    let grantedModelKey: string | undefined;
    const admissionScope = retryAccountId && autoScope ? { ...autoScope, retryAccountId } : autoScope;
    const account = await rotator.getActiveAccount(
      model,
      signal,
      providerId,
      admissionScope,
      (key) => {
        grantedModelKey = key;
      },
    );
    if (!account || (retryAccountId && getAccountIdentity(account) !== retryAccountId)) {
      if (account) rotator.finishRequest(account, grantedModelKey ?? routingModelKey(rotator, model, providerId), providerId);
      if (signal?.aborted) {
        return { ok: false, status: 499, errorText: "Client closed request" };
      }
      if (requestIsOff()) return modelOffOutcome();
      if (retryAccountId) {
        return { ok: false, status: 503, errorText: "Original retry account unavailable", retrySameAccountOnly: true };
      }
      return sendNoAccountsAvailable("rotation returned no available account");
    }

    const label = account.config.label || account.config.email;
    // Release this admission's pool even if later settings or catalog updates
    // change routing while token validation or the upstream request awaits.
    const modelKey = grantedModelKey ?? routingModelKey(rotator, model, providerId);
    retryAccountId = undefined;
    const displayModelKey = observedModelKey(
      rotator,
      body.displayModel || model,
      body.model,
    );
    const queueWaitMs = Date.now() - admissionStartedMs;
    const requestId = `${modelKey}-${Date.now().toString(36)}-${attempt + 1}`;
    const requestStartMs = Date.now();
    let accountReleased = false;
    const releaseCurrentAccount = (): void => {
      if (accountReleased) return;
      accountReleased = true;
      rotator.finishRequest(account, modelKey, providerId);
    };
    const rotateAndRelease = async (): Promise<AccountRuntime | null> => {
      releaseCurrentAccount();
      const nextAccount = await rotator.rotateToNext(model, account, providerId, autoScope);
      return nextAccount;
    };
    const logRequestEnd = (status: string | number, extra = ""): void => {
      log(
        `[${requestId}] END account=${label} model=${model} status=${status}${extra ? ` ${extra}` : ""} totalMs=${Date.now() - requestStartMs}`,
        rotator,
        status === 200 || status === 0 ? "info" : "warn",
      );
    };
    // The adapter resolved for this attempt can differ from the routed
    // providerId; record it once known so an abort outcome matches the
    // context a successful attempt would have returned.
    let abortProviderId = providerId ?? DEFAULT_PROVIDER;
    const buildAbortOutcome = (): RotationOutcome<T> => {
      if (!accountReleased) logRequestEnd(499, "client-aborted");
      return {
        ok: false,
        status: 499,
        errorText: "Client closed request",
        context: {
          account,
          label,
          modelKey,
          displayModelKey,
          requestId,
          requestStartMs,
          endpoint: "aborted",
          retries: attempt + extraSingleAccountRetries,
          providerId: abortProviderId,
          requestedModel: body.displayModel || model,
          selectedModel: model,
          selectionMode: body.selectionMode,
          selectionConfidence: body.selectionConfidence,
          selectionReason: body.selectionReason,
        },
        totalMs: Date.now() - requestStartMs,
      };
    };

    const waitForRetry = async (decision: Extract<UpstreamActionDecision, { kind: "retry" }>) => {
      if (!decision.retryAccountId) return true;
      retryAccountId = decision.retryAccountId;
      releaseCurrentAccount();
      try {
        await sleep(decision.backoffMs, signal);
        return true;
      } catch {
        return false;
      }
    };

    const guardMode = conversationGuardMode();
    const fingerprint =
      guardMode === "off" ? null : (options?.conversationFingerprint ?? null);
    const linkedEmail = fingerprint ? rotator.getConversationLink(fingerprint) : null;
    if (linkedEmail && linkedEmail !== account.config.email) {
      if (guardMode === "strict") {
        // The conversation was served by another account and has not been
        // compacted (a compacted history has a new fingerprint). Sending it here
        // would show the same history to a second account: refuse and release.
        releaseCurrentAccount();
        log(
          `[${requestId}] conversation linked to ${linkedEmail}; refused on ${label} until the session is compacted`,
          rotator,
          "warn",
        );
        return {
          ok: false,
          status: 409,
          errorText: COMPACT_SESSION_REQUIRED,
        };
      }
      // Advisory: ordinary rotation must keep serving the conversation. Forget
      // the stale pin and continue on the account the router selected.
      if (fingerprint) rotator.clearConversationLink(fingerprint);
      log(
        `[${requestId}] conversation previously linked to ${linkedEmail}; continuing on ${label}`,
        rotator,
        "warn",
      );
    }

    log(
      `[${requestId}] START account=${label} model=${model} attempt=${attempt + 1} queueMs=${queueWaitMs}`,
      rotator,
    );

    let accessHttpStatus: number | null = null;
    let activeProvider: ProviderAdapter | undefined;
    let activeCredGen = "";
    let ranApiRetryThisAttempt = false;
    let forwarded: ForwardedResponse | undefined;
    let activeContext: RotationAttemptContext | undefined;
    try {
      const provider = providerAdapterForModel(account, model, rotator, providerId);
      activeProvider = provider;
      abortProviderId = provider.id;
      if (requestIsOff(provider.id)) return modelOffOutcome();
      const skipJitter = Boolean(
        originalHeaders &&
          (originalHeaders["x-skip-safety-jitter"] === "true" ||
            originalHeaders["x-live-request"] === "true"),
      );
      const jitterMs = skipJitter ? 0 : rotator.getSafetyJitterMs(account);
      const globalDelayMs = skipJitter ? 0 : rotator.getGlobalDelayMs();
      const totalDelayMs = jitterMs + globalDelayMs;
      if (totalDelayMs > 0) {
        if (jitterMs > 0) {
          log(
            `[${requestId}] Safety slow-mode jitter ${jitterMs}ms for account/project daily budget pressure`,
            rotator,
            "warn",
          );
        }
        if (globalDelayMs > 0) {
          log(
            `[${requestId}] Global request delay ${globalDelayMs}ms applied to slow down requests`,
            rotator,
            "info",
          );
        }
        await sleep(totalDelayMs, signal);
      }

      if (requestIsOff(provider.id)) return modelOffOutcome();
      // A parent account may carry Google + Codex credentials; refresh the
      // selected provider, never merely the account's primary provider.
      await provider.ensureValidToken(account);
      await rotator.ensureProviderSession?.(account, provider.id, signal);
      if (requestIsOff(provider.id)) return modelOffOutcome();
      // The operator may also turn this provider off for just this account.
      if (rotator.isProviderOffForAccount?.(account, provider.id)) {
        logRequestEnd("account-provider-off");
        if (attempt < maxRetries) continue;
        return sendNoAccountsAvailable(`${provider.id} turned off for ${label}`);
      }
      if (rotator.getConfig?.().modelAccessShadow === true) logAccessPolicyShadow(account.config, provider.id, model, originalHeaders);
      if (account.flagged || account.invalidProviders?.[provider.id]) {
        logRequestEnd(account.flagged ? "account-quarantined" : "account-invalid");
        if (attempt < maxRetries) continue;
        return sendNoAccountsAvailable(
          account.flagged ? `${label} was quarantined` : `${label} credential invalidated`,
        );
      }
      const credentialGeneration = getCredentialGeneration(account, provider.id);
      activeCredGen = credentialGeneration;
      rotator.recordUpstreamAttempt(account);
      const accountRetryKey = account.config.email || label;
      const alreadyApiRetriedAccount = apiRetriedAccounts.has(accountRetryKey);
      const inlineRetryCfg =
        !alreadyApiRetriedAccount &&
        (forceSingleAccountApiRetry ||
          shouldUseInlineAntigravityApiRetry(rotator, account, modelKey, provider.id))
          ? buildAntigravityApiRetryConfig(rotator)
          : null;
      forceSingleAccountApiRetry = false;
      ranApiRetryThisAttempt = Boolean(inlineRetryCfg);
      if (ranApiRetryThisAttempt) apiRetriedAccounts.add(accountRetryKey);
      forwarded = await provider.forwardRequest(
        account,
        { ...body },
        originalHeaders,
        signal,
        {
          apiRetry: inlineRetryCfg
            ? {
                ...inlineRetryCfg,
                onRetry: () => {
                  extraSingleAccountRetries += 1;
                },
              }
            : false,
        },
      );
      const { response, endpoint } = forwarded;
      accessHttpStatus = response.status;
      const context: RotationAttemptContext = {
        account,
        label,
        modelKey,
        displayModelKey,
        requestId,
        requestStartMs,
        endpoint,
        retries: attempt + extraSingleAccountRetries,
        providerId: provider.id,
        requestedModel: body.displayModel || model,
        selectedModel: model,
        selectionMode: body.selectionMode,
        selectionConfidence: body.selectionConfidence,
        selectionReason: body.selectionReason,
      };
      activeContext = context;

      // Preserve explicit-model behavior. Auto uses payment/plan and timeout
      // responses as request-local exclusions before any client bytes are sent.
      if (options?.autoRecovery && [402, 408].includes(response.status)) {
        const errorText = response.status === 402
          ? "Upstream payment or plan restriction"
          : "Upstream request timed out";
        await response.body?.cancel().catch(() => {});
        observeAccessAttempt(account.config, provider.id, model, originalHeaders, response.status, errorText);
        logRequestEnd(response.status);
        return {
          ok: false,
          status: response.status,
          errorText,
          endpoint,
          context,
          totalMs: Date.now() - requestStartMs,
        };
      }

      if (!response.ok) observeAccessAttempt(account.config, provider.id, model, originalHeaders, response.status);
      const action = await classifyUpstreamResponse(
        response,
        endpoint,
        account,
        model,
        modelKey,
        provider.id,
      );

      if (action.kind !== "success") {
        observeAccessAttempt(account.config, provider.id, model, originalHeaders, response.status, action.errorText);
        const decision = await handleUpstreamAccountAction({
          action,
          provider,
          rotator,
          account,
          credentialGeneration,
          model,
          modelKey,
          autoScope,
          label,
          context,
          logRequestEnd,
          rotateAndRelease,
          canRetry: attempt < maxRetries,
          ranSingleAccountApiRetry: ranApiRetryThisAttempt,
          writeLog: (message, level = "info") => log(message, rotator, level),
          conversationFingerprint: fingerprint,
          conversationGuardStrict: guardMode === "strict",
        });
        if (decision.kind === "retry") {
          if (!(await waitForRetry(decision))) return buildAbortOutcome();
          continue;
        }
        if (
          attempt < maxRetries &&
          (decision.actionKind !== "rate-limited" ||
            Boolean(decision.noReplacementReason)) &&
          decision.actionKind !== "non-retryable-error" &&
          decision.actionKind !== "flagged-401" &&
          decision.actionKind !== "flagged-403" &&
          decision.actionKind !== "forbidden" &&
          decision.actionKind !== "not-found" &&
          decision.actionKind !== "bad-request" &&
          provider.id === DEFAULT_PROVIDER &&
          !apiRetriedAccounts.has(accountRetryKey) &&
          typeof rotator.getAccountCount === "function" &&
          buildAntigravityApiRetryConfig(rotator) !== null &&
          isAntigravityRetryableError({
            status: response.status,
            errorText: action.errorText,
            headers: response.headers,
          })
        ) {
          forceSingleAccountApiRetry = true;
          continue;
        }
        return failureDecisionToOutcome(decision);
      }

      // success
      const result = await onSuccess(response, context);
      const deferredErrorResponse = forwarded.getDeferredErrorResponse?.() ?? null;
      if (deferredErrorResponse) {
        const decision = await processDeferredUpstreamError({
          deferredResponse: deferredErrorResponse,
          endpoint,
          provider,
          rotator,
          account,
          credentialGeneration,
          model,
          modelKey,
          autoScope,
          label,
          context,
          originalHeaders,
          logRequestEnd,
          rotateAndRelease,
          canRetry: false,
          ranSingleAccountApiRetry: ranApiRetryThisAttempt,
          writeLog: (message, level = "info") => log(message, rotator, level),
          conversationFingerprint: fingerprint,
          conversationGuardStrict: guardMode === "strict",
        });
        if (decision) {
          return { ok: true, result, endpoint, context };
        }
      }
      const clientAborted =
        Boolean(signal?.aborted) ||
        (result !== null &&
          typeof result === "object" &&
          "aborted" in result &&
          Boolean((result as { aborted?: unknown }).aborted));
      if (clientAborted) {
        logRequestEnd(499, `endpoint=${endpoint} client-aborted`);
        return { ok: true, result, endpoint, context };
      }
      observeAccessAttempt(account.config, provider.id, model, originalHeaders, response.ok && result && typeof result === "object" && "streamError" in result && result.streamError ? 502 : response.status);
      // Strict mode pins the conversation on every successful turn (the
      // documented opt-in contract). Advisory mode never creates a link on
      // success, so ordinary rotation keeps moving requests between accounts.
      if (guardMode === "strict" && fingerprint && response.ok) {
        rotator.linkConversation(fingerprint, account.config.email);
      }
      const shouldRotate = rotator.recordRequest(account, model, providerId);
      const inTokens =
        result && typeof result === "object" && "inputTokens" in result
          ? (result as Record<string, unknown>).inputTokens
          : 0;
      const outTokens =
        result && typeof result === "object" && "outputTokens" in result
          ? (result as Record<string, unknown>).outputTokens
          : 0;
      const ttfbMs =
        result && typeof result === "object" && "firstByteMs" in result
          ? (result as Record<string, unknown>).firstByteMs
          : undefined;
      const ttfbInfo = ttfbMs !== undefined ? ` ttfbMs=${ttfbMs}` : "";
      const tokensInfo =
        inTokens || outTokens ? ` inTokens=${inTokens} outTokens=${outTokens}` : "";
      logRequestEnd(response.status, `endpoint=${endpoint}${ttfbInfo}${tokensInfo}`);
      if (shouldRotate) {
        await rotator.rotateToNext(model, account, providerId, autoScope);
      }
      return { ok: true, result, endpoint, context };
    } catch (err) {
      if (signal?.aborted) {
        return buildAbortOutcome();
      }
      const deferredErrResponse = resolveDeferredUpstreamErrorResponse(forwarded, err);
      if (deferredErrResponse && activeProvider) {
        const fallbackContext: RotationAttemptContext = activeContext ?? {
          account,
          label,
          modelKey,
          displayModelKey,
          requestId,
          requestStartMs,
          endpoint: "unknown",
          retries: attempt + extraSingleAccountRetries,
          providerId: activeProvider.id,
          requestedModel: body.displayModel || model,
          selectedModel: model,
          selectionMode: body.selectionMode,
          selectionConfidence: body.selectionConfidence,
          selectionReason: body.selectionReason,
        };
        const decision = await processDeferredUpstreamError({
          deferredResponse: deferredErrResponse,
          endpoint: fallbackContext.endpoint,
          provider: activeProvider,
          rotator,
          account,
          credentialGeneration: activeCredGen || getCredentialGeneration(account, activeProvider.id),
          model,
          modelKey,
          autoScope,
          label,
          context: fallbackContext,
          originalHeaders,
          logRequestEnd,
          rotateAndRelease,
          canRetry: attempt < maxRetries,
          ranSingleAccountApiRetry: ranApiRetryThisAttempt,
          writeLog: (message, level = "info") => log(message, rotator, level),
          conversationFingerprint: fingerprint,
          conversationGuardStrict: guardMode === "strict",
        });
        if (decision) {
          if (decision.kind === "retry") {
            if (!(await waitForRetry(decision))) return buildAbortOutcome();
            continue;
          }
          return failureDecisionToOutcome(decision);
        }
      }
      if (accessHttpStatus === null || accessHttpStatus < 400) observeAccessAttempt(account.config, providerId ?? DEFAULT_PROVIDER, model, originalHeaders, null, "", isFetchTransportError(err));
      const formattedError = formatError(err);
      log(
        `[${label}] Request failed: ${formattedError}`,
        rotator,
        isFetchTransportError(err) ? "warn" : "error",
      );
      logRequestEnd(
        isFetchTransportError(err) ? "fetch-error" : 500,
        `error=${formattedError.slice(0, 120)}`,
      );
      if (!isFetchTransportError(err)) {
        rotator.markError(account, formattedError);
        return {
          ok: false,
          status: 502,
          errorText: GENERIC_UPSTREAM_ERROR,
          context: {
            account,
            label,
            modelKey,
            displayModelKey,
            requestId,
            requestStartMs,
            endpoint: "unknown",
            retries: attempt,
          },
          totalMs: Date.now() - requestStartMs,
        };
      }
      if (attempt >= maxRetries) {
        return {
          ok: false,
          status: 502,
          errorText: "All retry attempts failed",
          context: {
            account,
            label,
            modelKey,
            displayModelKey,
            requestId,
            requestStartMs,
            endpoint: "unknown",
            retries: attempt + extraSingleAccountRetries,
          },
          totalMs: Date.now() - requestStartMs,
        };
      }
      const transportRetryKey = account.config.email || label;
      const nextAccount = await rotateAndRelease();
      if (!nextAccount) {
        if (rotator.hasPendingSwitchCooldown?.(model, providerId, Date.now(), autoScope)) {
          continue;
        }
        if (apiRetriedAccounts.has(transportRetryKey)) {
          return {
            ok: false,
            status: 502,
            errorText: "All retry attempts failed",
            context: {
              account,
              label,
              modelKey,
              displayModelKey,
              requestId,
              requestStartMs,
              endpoint: "unknown",
              retries: attempt + extraSingleAccountRetries,
            },
            totalMs: Date.now() - requestStartMs,
          };
        }
        if (
          providerId === DEFAULT_PROVIDER &&
          typeof rotator.getAccountCount === "function" &&
          isRetryableFetchError(err) &&
          buildAntigravityApiRetryConfig(rotator) !== null
        ) {
          forceSingleAccountApiRetry = true;
          continue;
        }
        const waited = await sleepTransportRetry(
          requestId,
          label,
          attempt,
          maxRetries,
          rotator,
          signal,
        );
        if (!waited) {
          return buildAbortOutcome();
        }
        continue;
      }
      continue;
    } finally {
      releaseCurrentAccount();
    }
  }

  return { ok: false, status: 502, errorText: "All retry attempts failed" };
}

function log(
  msg: string,
  rotator?: AccountRotator,
  level: "info" | "warn" | "error" = "info",
): void {
  proxyLogger.log(level, msg);
  rotator?.recordProxyEvent(msg, level);
}

async function sleepTransportRetry(
  requestId: string,
  label: string,
  attempt: number,
  maxRetries: number,
  rotator?: AccountRotator,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  // Twin to Antigravity continuation.sleepForMidStreamRetry: 100ms base -> 5s cap, [0.5, 1.0) jitter.
  const backoffMs = calculateContinuationBackoffMs(attempt + 1);
  log(
    `[${requestId}] Retrying after transport error on current account ${label} in ${backoffMs}ms (attempt ${attempt + 1}/${maxRetries})`,
    rotator,
    "warn",
  );
  try {
    await sleep(backoffMs, signal);
    return true;
  } catch {
    return false;
  }
}

function isGeminiGenerateContentPath(pathname: string): boolean {
  const prefix = "/v1beta/models/";
  if (!pathname.startsWith(prefix)) return false;

  const separator = pathname.lastIndexOf(":");
  if (separator <= prefix.length || separator === pathname.length - 1) {
    return false;
  }

  const operation = pathname.slice(separator + 1);
  return operation === "generateContent" || operation === "streamGenerateContent";
}

/**
 * Handle a proxied API request.
 */
async function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
  onComplete?: () => void,
  nativeOllamaChat = false,
): Promise<void> {
  let bodyBuffer: Buffer;
  try {
    bodyBuffer = await readLimitedBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Payload too large",
          limitBytes: err.limitBytes,
        }),
      );
      return;
    }
    throw err;
  }
  let body: RequestBody;
  let providerHint: unknown;
  const providerId = nativeOllamaChat ? "ollama" : DEFAULT_PROVIDER;
  if (nativeOllamaChat) {
    // Native /api/chat payload ({model, messages, stream, options}) is
    // translated to the internal body shape; the internal validator expects
    // the wrapped format, so parse the native shape first.
    let raw: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(bodyBuffer.toString("utf-8"));
      raw = isRecord(parsed) ? parsed : {};
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }
    if (typeof raw.model !== "string" || raw.model === "") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid request body: model required" }));
      return;
    }
    if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: "Invalid request body: messages required" }),
      );
      return;
    }
    providerHint = raw.providerId;
    body = {
      project: "",
      model: raw.model,
      request: raw,
      displayModel: raw.model,
      requestType: "ollama-chat",
    };
  } else {
    try {
      const parsed: unknown = JSON.parse(bodyBuffer.toString("utf-8"));
      const validation = validateProxyRequestBody(parsed);
      if (!validation.ok || !validation.value) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "Invalid request body",
            details: validation.errors,
          }),
        );
        return;
      }
      body = validation.value as RequestBody;
      providerHint = body.providerId;
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }
  }

  const auth = await authenticateVirtualKey(req, body.model);
  if (!auth.authenticated) {
    sendAuthErrorResponse(res, auth);
    return;
  }
  // Native envelopes belong to their endpoint's provider. A hint may confirm
  // that provider, but cannot change how this payload is admitted or forwarded.
  if (providerHint !== undefined && providerHint !== providerId) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `body.providerId must be '${providerId}' for this native endpoint` }));
    return;
  }
  body.providerId = providerId;
  const requestIsOff = (): boolean => isRequestOff(rotator, {
    model: body.model,
    requestedModel: body.requestedModel,
    catalogModel: body.catalogModel,
    providerId,
  });
  const sendModelOff = (): void => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: modelOffMessage(body.model), model: body.model }));
  };
  if (requestIsOff()) {
    sendModelOff();
    return;
  }
  const apiKeyHash = auth.key?.tokenHash || (auth.rawKey ? hashKey(auth.rawKey) : null);
  const { controller: clientController } = attachClientAbortController(req, res);

  const proxyLog = (
    msg: string,
    level: "info" | "warn" | "error" = "info",
  ): void => {
    log(msg, rotator, level);
  };
  if (bodyBuffer.length > LARGE_CONTEXT_WARN_BYTES) {
    proxyLog(
      `[${body.model}] Large request body ${bodyBuffer.length} bytes; high context pressure increases rate-limit/flag risk`,
      "warn",
    );
  }

  const sendNoAccountsAvailable = (reason: string): void => {
    if (clientController.signal.aborted || res.destroyed) return;
    proxyLog(`[${body.model}] No healthy account available: ${reason}`, "warn");
    const retryAfterMs = rotator.getRetryAfterMs(body.model, providerId, accessScope);
    if (retryAfterMs > 0) {
      const retrySec = Math.ceil(retryAfterMs / 1000);
      res.writeHead(429, {
        "Content-Type": "application/json",
        "Retry-After": String(retrySec),
      });
      res.end(
        JSON.stringify({
          error: `Rate limit exceeded. All accounts cooling down. Please wait ${retrySec} seconds before retrying.`,
          reason,
          model: body.model,
          retryAfterMs,
          retryAfterSeconds: retrySec,
        }),
      );
      return;
    }
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: "All accounts exhausted or disabled",
        reason,
        model: body.model,
        retryable: false,
      }),
    );
  };
  const sendFailureDecision = (decision: UpstreamFailureDecision): void => {
    if (clientController.signal.aborted || res.destroyed) return;
    if (decision.noReplacementReason) {
      sendNoAccountsAvailable(decision.noReplacementReason);
      return;
    }

    const label = decision.context.label;
    if (decision.actionKind === "rate-limited") {
      const retryAfterMs = decision.retryAfterMs ?? 0;
      res.writeHead(429, {
        "Content-Type": "application/json",
        "Retry-After": String(Math.ceil(retryAfterMs / 1000)),
      });
      res.end(
        JSON.stringify({
          error: decision.providerResourceExhausted
            ? "Resource exhausted"
            : "Rate limited",
          reason: decision.providerResourceExhausted
            ? `${label} hit provider RESOURCE_EXHAUSTED; not retrying another account to avoid pool-wide hammering`
            : `${label} was rate limited; not retrying another account for account-safety`,
          model: body.model,
          account: label,
          retryAfterMs,
        }),
      );
      return;
    }

    if (decision.actionKind === "forbidden") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(decision.errorText || JSON.stringify({ error: "Forbidden" }));
      return;
    }

    if (decision.actionKind === "not-found") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(decision.errorText || JSON.stringify({ error: "Not found" }));
      return;
    }

    if (decision.actionKind === "bad-request") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(decision.errorText || JSON.stringify({ error: "Bad request" }));
      return;
    }

    if (decision.actionKind === "server-error-503") {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(
        decision.errorText ||
          JSON.stringify({
            error: "Server unavailable",
            account: label,
            model: body.model,
          }),
      );
      return;
    }

    res.writeHead(decision.status, { "Content-Type": "application/json" });
    res.end(decision.errorText || JSON.stringify({ error: "Upstream error" }));
  };

  const policyModel = requiresAntigravityAccessPolicy(body.model) ? body.model : body.catalogModel ?? body.model;
  const accessScope = providerId === DEFAULT_PROVIDER && requiresAntigravityAccessPolicy(policyModel)
    ? { providerId, modelId: policyModel }
    : undefined;
  const maxRetries = getStreamRecoveryMaxRetries(rotator);
  const maxAttempts = maxRetries + 1;
  const apiRetriedAccounts = new Set<string>();
  let forceSingleAccountApiRetry = false;
  let extraSingleAccountRetries = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (requestIsOff()) {
      sendModelOff();
      return;
    }
    const admissionStartedMs = Date.now();
    let grantedModelKey: string | undefined;
    const account = await rotator.getActiveAccount(
      body.model,
      clientController.signal,
      providerId,
      accessScope,
      (key) => {
        grantedModelKey = key;
      },
    );
    if (!account) {
      if (clientController.signal.aborted || res.destroyed) return;
      if (requestIsOff()) {
        sendModelOff();
        return;
      }
      sendNoAccountsAvailable("rotation returned no available account");
      return;
    }

    const label = account.config.label || account.config.email;
    const modelKey = grantedModelKey ?? routingModelKey(rotator, body.model, providerId);
    const displayModelKey = observedModelKey(rotator, body.model); // metrics/logs
    const queueWaitMs = Date.now() - admissionStartedMs;
    const requestId = `${modelKey}-${Date.now().toString(36)}-${attempt + 1}`;
    let accountReleased = false;
    const releaseCurrentAccount = (): void => {
      if (accountReleased) return;
      accountReleased = true;
      rotator.finishRequest(account, modelKey, providerId);
    };
    const rotateAndRelease = async (): Promise<AccountRuntime | null> => {
      releaseCurrentAccount();
      const nextAccount = await rotator.rotateToNext(body.model, account, providerId, accessScope);
      return nextAccount;
    };
    proxyLog(
      `[${requestId}] START account=${label} model=${body.model} attempt=${attempt + 1} queueMs=${queueWaitMs}`,
    );
    const requestStartMs = Date.now();
    const logRequestEnd = (status: string | number, extra = ""): void => {
      proxyLog(
        `[${requestId}] END account=${label} model=${body.model} status=${status}${extra ? ` ${extra}` : ""} totalMs=${Date.now() - requestStartMs}`,
        status === 200 || status === 0 ? "info" : "warn",
      );
    };
    const recordOutcome = (
      statusCode: number,
      ttfbMs = 0,
      totalMs = Date.now() - requestStartMs,
      inputTokens = 0,
      outputTokens = 0,
    ): void => {
      rotator.recordRequestLog({
        model: modelKey,
        account: label,
        statusCode,
        ttfbMs,
        totalMs,
        inputTokens,
        outputTokens,
      });
    };

    let accessHttpStatus: number | null = null;
    let activeProvider: ProviderAdapter | undefined;
    let activeCredGen = "";
    let ranApiRetryThisAttempt = false;
    let forwarded: ForwardedResponse | undefined;
    let activeContext: RotationAttemptContext | undefined;
    try {
      if (requestIsOff()) {
        sendModelOff();
        return;
      }
      const skipJitter = req.headers["x-skip-safety-jitter"] === "true" || req.headers["x-live-request"] === "true";
      const jitterMs = skipJitter ? 0 : rotator.getSafetyJitterMs(account);
      const globalDelayMs = skipJitter ? 0 : rotator.getGlobalDelayMs();
      const totalDelayMs = jitterMs + globalDelayMs;
      if (totalDelayMs > 0) {
        if (jitterMs > 0) {
          proxyLog(
            `[${requestId}] Safety slow-mode jitter ${jitterMs}ms for account/project daily budget pressure`,
            "warn",
          );
        }
        if (globalDelayMs > 0) {
          proxyLog(
            `[${requestId}] Global request delay ${globalDelayMs}ms applied to slow down requests`,
            "info",
          );
        }
        await sleep(totalDelayMs, clientController.signal);
      }
      if (requestIsOff()) {
        sendModelOff();
        return;
      }
      const provider = providerAdapterForModel(
        account,
        body.model,
        rotator,
        providerId,
      );
      activeProvider = provider;
      await provider.ensureValidToken(account);
      await rotator.ensureProviderSession?.(account, provider.id, clientController.signal);
      if (requestIsOff()) {
        sendModelOff();
        return;
      }
      // The operator may also turn this provider off for just this account.
      if (rotator.isProviderOffForAccount?.(account, providerId)) {
        logRequestEnd("account-provider-off");
        if (attempt < maxRetries) continue;
        sendNoAccountsAvailable(`${providerId} turned off for ${label}`);
        return;
      }
      if (rotator.getConfig?.().modelAccessShadow === true) logAccessPolicyShadow(account.config, provider.id, body.model, flattenHeaders(req.headers));
      if (account.flagged || account.invalidProviders?.[provider.id]) {
        logRequestEnd(account.flagged ? "account-quarantined" : "account-invalid");
        if (attempt < maxRetries) continue;
        sendNoAccountsAvailable(
          account.flagged ? `${label} was quarantined` : `${label} credential invalidated`,
        );
        return;
      }
      const credentialGeneration = getCredentialGeneration(account, provider.id);
      activeCredGen = credentialGeneration;
      rotator.recordUpstreamAttempt(account);
      const accountRetryKey = account.config.email || label;
      const alreadyApiRetriedAccount = apiRetriedAccounts.has(accountRetryKey);
      const inlineRetryCfg =
        !alreadyApiRetriedAccount &&
        (forceSingleAccountApiRetry ||
          shouldUseInlineAntigravityApiRetry(rotator, account, modelKey, provider.id))
          ? buildAntigravityApiRetryConfig(rotator)
          : null;
      forceSingleAccountApiRetry = false;
      ranApiRetryThisAttempt = Boolean(inlineRetryCfg);
      if (ranApiRetryThisAttempt) apiRetriedAccounts.add(accountRetryKey);
      forwarded = await provider.forwardRequest(
        account,
        { ...body },
        flattenHeaders(req.headers),
        clientController.signal,
        {
          apiRetry: inlineRetryCfg
            ? {
                ...inlineRetryCfg,
                onRetry: () => {
                  extraSingleAccountRetries += 1;
                },
              }
            : false,
        },
      );
      const { response, endpoint } = forwarded;
      accessHttpStatus = response.status;
      const context: RotationAttemptContext = {
        account,
        label,
        modelKey,
        displayModelKey,
        requestId,
        requestStartMs,
        endpoint,
        retries: attempt + extraSingleAccountRetries,
        providerId: provider.id,
        requestedModel: body.displayModel || body.model,
        selectedModel: body.model,
        selectionMode: body.selectionMode,
        selectionConfidence: body.selectionConfidence,
        selectionReason: body.selectionReason,
      };
      activeContext = context;

      if (!response.ok) observeAccessAttempt(account.config, provider.id, body.model, flattenHeaders(req.headers), response.status);
      const action = await classifyUpstreamResponse(
        response,
        endpoint,
        account,
        body.model,
        modelKey,
        provider.id,
      );

      if (action.kind !== "success") {
        observeAccessAttempt(account.config, provider.id, body.model, flattenHeaders(req.headers), response.status, action.errorText);
        const decision = await handleUpstreamAccountAction({
          action,
          provider,
          rotator,
          account,
          credentialGeneration,
          model: body.model,
          modelKey,
          autoScope: accessScope,
          label,
          context,
          logRequestEnd,
          rotateAndRelease,
          canRetry: attempt < maxRetries,
          ranSingleAccountApiRetry: ranApiRetryThisAttempt,
          writeLog: proxyLog,
          recordFailureAttempt: recordOutcome,
        });
        if (decision.kind === "retry") continue;
        if (
          attempt < maxRetries &&
          (decision.actionKind !== "rate-limited" ||
            Boolean(decision.noReplacementReason)) &&
          decision.actionKind !== "non-retryable-error" &&
          decision.actionKind !== "flagged-401" &&
          decision.actionKind !== "flagged-403" &&
          decision.actionKind !== "forbidden" &&
          decision.actionKind !== "not-found" &&
          decision.actionKind !== "bad-request" &&
          provider.id === DEFAULT_PROVIDER &&
          !apiRetriedAccounts.has(accountRetryKey) &&
          typeof rotator.getAccountCount === "function" &&
          buildAntigravityApiRetryConfig(rotator) !== null &&
          isAntigravityRetryableError({
            status: response.status,
            errorText: action.errorText,
            headers: response.headers,
          })
        ) {
          forceSingleAccountApiRetry = true;
          continue;
        }
        sendFailureDecision(decision);
        return;
      }

      // Success or non-error client response
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        if (
          key.toLowerCase() !== "transfer-encoding" &&
          key.toLowerCase() !== "connection"
        ) {
          responseHeaders[key] = value;
        }
      });

      const rotatorHeaders = buildRotatorResponseHeaders({
        accountLabel: label,
        model: displayModelKey || body.displayModel || body.model,
        ttfbMs: Date.now() - requestStartMs,
        healthScore: account.healthScore,
        routingPolicy: rotator?.getConfig?.()?.routingPolicy || "timer-first",
        retries: attempt + extraSingleAccountRetries,
        requestedModel: body.displayModel || body.model,
        selectedProvider: provider.id,
        modelSelection: body.selectionMode,
        selectionConfidence: body.selectionConfidence,
        selectionReason: body.selectionReason,
      });
      Object.assign(responseHeaders, rotatorHeaders);

      let shouldRotate = false;
      try {
        const usage = await streamResponseBody(
          response.body,
          req,
          res,
          label,
          proxyLog,
          response.status,
          responseHeaders,
          provider.createStreamAccumulator(),
          rotator.getConfig?.()?.sseKeepaliveIntervalMs,
          provider.id === DEFAULT_PROVIDER ? FIRST_EVENT_TIMEOUT_MS : undefined,
        );
        const totalMs = Date.now() - requestStartMs;
        const ttfbMs = usage?.firstByteMs ?? totalMs;
        const clientAborted = clientController.signal.aborted || res.destroyed;
        if (!clientAborted) {
          shouldRotate = rotator.recordRequest(account, body.model, providerId);
        }
        const outcomeStatus = clientAborted ? 499 : usage?.streamError ? 502 : response.status;
        if (!clientAborted) {
          observeAccessAttempt(account.config, provider.id, body.model, flattenHeaders(req.headers), response.ok ? outcomeStatus : response.status);
          rotator.recordLatency(body.displayModel || body.model, ttfbMs, totalMs);
        }
        logRequestEnd(outcomeStatus, `ttfbMs=${ttfbMs} inTokens=${usage?.inputTokens ?? 0} outTokens=${usage?.outputTokens ?? 0} endpoint=${endpoint}`);
        rotator.recordRequestLog({
          model: displayModelKey,
          account: label,
          statusCode: outcomeStatus,
          ttfbMs,
          totalMs,
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
        });
        logSpend({
          requestId,
          apiKeyHash,
          model: displayModelKey,
          accountEmail: label,
          callType: "native",
          status: outcomeStatus >= 200 && outcomeStatus < 300 ? "success" : "failure",
          promptTokens: usage?.inputTokens ?? 0,
          completionTokens: usage?.outputTokens ?? 0,
          totalTokens: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
          startTime: new Date(requestStartMs).toISOString(),
          endTime: new Date().toISOString(),
          ttfbMs,
          durationMs: totalMs,
          requestMessages: body.request || body,
          responseContent: usage?.responseText
            ? { candidates: [{ content: { parts: [{ text: usage.responseText }] }, finishReason: "STOP" }] }
            : null,
          requesterIp: req.socket?.remoteAddress || null,
        });
        if (usage && (usage.inputTokens > 0 || usage.outputTokens > 0)) {
          rotator.recordTokenUsage(
            body.displayModel || body.model,
            usage.inputTokens,
            usage.outputTokens,
          );
        }
      } catch (err) {
        proxyLog(`[${label}] Stream setup error: ${err}`, "warn");
        if (err instanceof PreFlushStreamError) throw err;
      }
      const deferredAfterStream = forwarded.getDeferredErrorResponse?.() ?? null;
      if (deferredAfterStream) {
        await processDeferredUpstreamError({
          deferredResponse: deferredAfterStream,
          endpoint,
          provider,
          rotator,
          account,
          credentialGeneration,
          model: body.model,
          modelKey,
          autoScope: accessScope,
          label,
          context,
          originalHeaders: flattenHeaders(req.headers),
          logRequestEnd,
          rotateAndRelease,
          canRetry: false,
          ranSingleAccountApiRetry: ranApiRetryThisAttempt,
          writeLog: proxyLog,
          recordFailureAttempt: recordOutcome,
        });
      }
      res.end();

      if (shouldRotate) {
        await rotator.rotateToNext(body.model, account, providerId, accessScope);
      }
      return;
    } catch (err) {
      if (clientController.signal.aborted || res.destroyed) return;
      const deferredErrResponse = resolveDeferredUpstreamErrorResponse(forwarded, err);
      if (deferredErrResponse && activeProvider) {
        const fallbackContext: RotationAttemptContext = activeContext ?? {
          account,
          label,
          modelKey,
          displayModelKey,
          requestId,
          requestStartMs,
          endpoint: "unknown",
          retries: attempt + extraSingleAccountRetries,
          providerId: activeProvider.id,
          requestedModel: body.displayModel || body.model,
          selectedModel: body.model,
          selectionMode: body.selectionMode,
          selectionConfidence: body.selectionConfidence,
          selectionReason: body.selectionReason,
        };
        const decision = await processDeferredUpstreamError({
          deferredResponse: deferredErrResponse,
          endpoint: fallbackContext.endpoint,
          provider: activeProvider,
          rotator,
          account,
          credentialGeneration: activeCredGen || getCredentialGeneration(account, activeProvider.id),
          model: body.model,
          modelKey,
          autoScope: accessScope,
          label,
          context: fallbackContext,
          originalHeaders: flattenHeaders(req.headers),
          logRequestEnd,
          rotateAndRelease,
          canRetry: !res.headersSent && !res.destroyed && attempt < maxRetries,
          ranSingleAccountApiRetry: ranApiRetryThisAttempt,
          writeLog: proxyLog,
          recordFailureAttempt: recordOutcome,
        });
        if (decision) {
          if (!res.headersSent && !res.destroyed) {
            if (decision.kind === "retry") continue;
            sendFailureDecision(decision);
            return;
          }
          res.end();
          return;
        }
      }
      if (accessHttpStatus === null || accessHttpStatus < 400) observeAccessAttempt(account.config, providerId, body.model, flattenHeaders(req.headers), null, "", isFetchTransportError(err));
      const formattedError = formatError(err);
      proxyLog(
        `[${label}] Request failed: ${formattedError}`,
        isFetchTransportError(err) ? "warn" : "error",
      );
      recordOutcome(isFetchTransportError(err) ? 0 : 500);
      logRequestEnd(
        isFetchTransportError(err) ? "fetch-error" : 500,
        `error=${formattedError.slice(0, 120)}`,
      );
      if (!isFetchTransportError(err)) {
        rotator.markError(account, formattedError);
      }
      if (res.headersSent || res.destroyed) {
        res.end();
        return;
      }
      if (!isFetchTransportError(err) || attempt >= maxRetries) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: GENERIC_UPSTREAM_ERROR }));
        return;
      }
      const transportRetryKey = account.config.email || label;
      const nextAccount = await rotateAndRelease();
      if (!nextAccount) {
        if (rotator.hasPendingSwitchCooldown?.(body.model, providerId, Date.now(), accessScope)) {
          continue;
        }
        if (apiRetriedAccounts.has(transportRetryKey)) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: GENERIC_UPSTREAM_ERROR }));
          return;
        }
        if (
          providerId === DEFAULT_PROVIDER &&
          typeof rotator.getAccountCount === "function" &&
          isRetryableFetchError(err) &&
          buildAntigravityApiRetryConfig(rotator) !== null
        ) {
          forceSingleAccountApiRetry = true;
          continue;
        }
        const waited = await sleepTransportRetry(
          requestId,
          label,
          attempt,
          maxRetries,
          rotator,
          clientController.signal,
        );
        if (!waited) return;
        continue;
      }
      continue;
    } finally {
      releaseCurrentAccount();
      if (onComplete) onComplete();
    }
  }

  if (clientController.signal.aborted || res.destroyed) return;
  if (!res.headersSent) {
    res.writeHead(502, { "Content-Type": "application/json" });
  }
  res.end(JSON.stringify({ error: "All retry attempts failed" }));
}

const CODE_ASSIST_ROUTING_MODEL = "gemini-3-flash";

async function handleCodeAssistPassthrough(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
  action: CodeAssistAction,
): Promise<void> {
  const initialAuth = await authenticateVirtualKey(req);
  if (!initialAuth.authenticated) {
    sendAuthErrorResponse(res, initialAuth);
    return;
  }

  let bodyBuffer: Buffer;
  try {
    bodyBuffer = await readLimitedBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Payload too large", limitBytes: err.limitBytes }));
      return;
    }
    throw err;
  }

  let body: unknown;
  try {
    body = JSON.parse(bodyBuffer.toString("utf-8")) as unknown;
    validateCodeAssistPayload(action, body);
  } catch (err) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: err instanceof Error ? err.message : "Invalid Code Assist request",
    }));
    return;
  }

  const bodyRecord = body as Record<string, unknown>;
  const innerRequest = bodyRecord.request;
  const innerModel =
    typeof innerRequest === "object" && innerRequest !== null && !Array.isArray(innerRequest)
      ? (innerRequest as Record<string, unknown>).model
      : undefined;
  const rawTargetModel =
    typeof bodyRecord.model === "string" && bodyRecord.model.trim()
      ? bodyRecord.model
      : typeof innerModel === "string"
        ? innerModel
        : "";
  // countTokens carries the model as `models/<id>` inside `request`.
  const targetModel = rawTargetModel.trim().replace(/^models\//, "");
  if (
    targetModel &&
    initialAuth.key?.models &&
    initialAuth.key.models.length > 0 &&
    !initialAuth.key.models.includes("*")
  ) {
    const modelAuth = await authenticateVirtualKey(req, targetModel);
    if (!modelAuth.authenticated) {
      sendAuthErrorResponse(res, modelAuth);
      return;
    }
  }

  const provider = getProviderAdapter(DEFAULT_PROVIDER);
  if (!provider.forwardCodeAssistRequest) {
    res.writeHead(501, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Code Assist passthrough is unavailable" }));
    return;
  }

  const { controller: clientController } = attachClientAbortController(req, res);

  const maxRetries = getStreamRecoveryMaxRetries(rotator);
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let account: AccountRuntime | null;
    let grantedModelKey: string | undefined;
    try {
      account = await rotator.getActiveAccount(
        CODE_ASSIST_ROUTING_MODEL,
        clientController.signal,
        DEFAULT_PROVIDER,
        undefined,
        (key) => {
          grantedModelKey = key;
        },
      );
    } catch {
      if (clientController.signal.aborted || res.destroyed) return;
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Account token refresh failed" }));
      return;
    }
    if (!account) {
      if (clientController.signal.aborted || res.destroyed) return;
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "All Google accounts exhausted or disabled" }));
      return;
    }

    const releaseModelKey =
      grantedModelKey ??
      routingModelKey(rotator, CODE_ASSIST_ROUTING_MODEL, DEFAULT_PROVIDER);
    let accountReleased = false;
    const releaseCurrentAccount = (): void => {
      if (accountReleased) return;
      accountReleased = true;
      rotator.finishRequest(account, releaseModelKey, DEFAULT_PROVIDER);
    };

    try {
      // getActiveAccount performs the normal account lifecycle check, but the
      // explicit provider call is required for dual Google+Ollama accounts.
      await provider.ensureValidToken(account);
      if (account.flagged || account.disabled || account.invalidProviders?.[DEFAULT_PROVIDER]) {
        if (attempt < maxRetries) continue;
        if (clientController.signal.aborted || res.destroyed) return;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "All Google accounts exhausted or disabled" }));
        return;
      }
      clientController.signal.throwIfAborted();
      const generation = getCredentialGeneration(account, DEFAULT_PROVIDER);
      rotator.recordUpstreamAttempt(account);
      const forwarded = await provider.forwardCodeAssistRequest(
        account,
        action,
        body,
        flattenHeaders(req.headers),
        clientController.signal,
      );
      const responseBody = await forwarded.response.text();
      const sanction = parseAntigravityAccountSanction(DEFAULT_PROVIDER, action, forwarded.response.status, responseBody);
      if (sanction && getCredentialGeneration(account, DEFAULT_PROVIDER) === generation) {
        await rotator.quarantineAccountAfterForbidden(account, sanction, DEFAULT_PROVIDER);
      }
      if (clientController.signal.aborted || res.destroyed) return;
      res.writeHead(forwarded.response.status, {
        "Content-Type": forwarded.response.headers.get("content-type") || "application/json",
      });
      res.end(responseBody);
      return;
    } catch (err) {
      if (clientController.signal.aborted || res.destroyed) return;
      if (!isFetchTransportError(err) || attempt >= maxRetries) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Code Assist upstream request failed" }));
        return;
      }
      releaseCurrentAccount();
      const nextAccount = await rotator.rotateToNext(CODE_ASSIST_ROUTING_MODEL, account);
      if (!nextAccount) {
        const label = account.config.label || account.config.email;
        const waited = await sleepTransportRetry(
          action,
          label,
          attempt,
          maxRetries,
          rotator,
          clientController.signal,
        );
        if (!waited) return;
        continue;
      }
      continue;
    } finally {
      releaseCurrentAccount();
    }
  }
}

function decodePathSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function flattenHeaders(
  headers: IncomingMessage["headers"],
): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value) {
      flat[key] = Array.isArray(value) ? value.join(", ") : value;
    }
  }
  return flat;
}

export function startProxy(
  rotator: AccountRotator,
  port: number,
  bindHost = "0.0.0.0",
): Server {
  startVersionChecker();
  startNotificationPoller();
  const sseClients = new Set<ServerResponse>();
  let sseBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  let benchmarkRunning = false;
  const SSE_THROTTLE_MS = 1000; // max 1 push/second

  const scheduleSseBroadcast = (): void => {
    if (sseBroadcastTimer) return; // already scheduled
    sseBroadcastTimer = setTimeout(() => {
      sseBroadcastTimer = null;
      if (sseClients.size === 0) return;
      const data = JSON.stringify(rotator.getStatus());
      for (const client of sseClients) {
        try {
          client.write(`data: ${data}\n\n`);
        } catch {
          sseClients.delete(client);
        }
      }
    }, SSE_THROTTLE_MS);
  };

  const liveHub = new DashboardLiveHub({
    getStatus: () => rotator.getStatus(),
    capabilities: () => ({ database: isDbConfigured() }),
  });
  prewarmDashboard();

  // Hook into rotator state changes to trigger SSE
  const origSaveState = rotator.saveState.bind(rotator);
  rotator.saveState = (): Promise<void> => {
    const write = origSaveState();
    scheduleSseBroadcast();
    liveHub.schedule();
    return write;
  };

  const usageLimits = createUsageLimitsHandler(() => liveHub.snapshot().overview);
  const server = createServer((req, res) => {
    const method = req.method?.toUpperCase();
    const url = req.url || "";
    const pathname = url.split("?")[0];

    if (pathname === USAGE_LIMITS_PATH) {
      void usageLimits(req, res);
      return;
    }
    if (carriesUsageReadToken(req)) {
      res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end('{"error":"read_credential_scope"}');
      return;
    }

    // CORS headers for API consumers (e.g. MindWhisperAI, local frontends)
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/") {
      const query = url.includes("?") ? url.slice(url.indexOf("?")) : "";
      res.writeHead(302, { Location: `/dashboard${query}`, "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (method === "GET" && pathname.startsWith("/dashboard/assets/")) {
      void serveDashboardAsset(req, res, pathname);
      return;
    }

    // The app shell is static and holds no data; the app signs in through
    // /api/session and every data route below stays admin-only.
    if (
      method === "GET" &&
      (pathname === "/dashboard" || pathname.startsWith("/dashboard/"))
    ) {
      if (redirectDashboardTokenLink(req, res)) return;
      trackFeature("dashboard");
      void serveDashboardShell(res);
      return;
    }

    if (method === "GET" && pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === "/api/session") {
      if (method === "GET") {
        serveSessionInfoApi(req, res);
        return;
      }
      if (method === "POST") {
        void serveCreateSessionApi(req, res);
        return;
      }
      if (method === "DELETE") {
        serveDeleteSessionApi(req, res);
        return;
      }
    }

    if (method === "GET" && pathname === "/api/dashboard/snapshot") {
      if (!requireAdmin(req, res)) return;
      serveDashboardSnapshotApi(req, res, liveHub);
      return;
    }

    if (method === "GET" && pathname === "/api/dashboard/stream") {
      if (!requireAdmin(req, res)) return;
      liveHub.addClient(res);
      return;
    }

    if (method === "GET" && pathname === "/api/dashboard/usage") {
      if (!requireAdmin(req, res)) return;
      serveDashboardUsageApi(req, res, rotator);
      return;
    }

    if (method === "GET" && pathname === "/api/dashboard/usage/export") {
      if (!requireAdmin(req, res)) return;
      serveDashboardUsageExportApi(req, res, rotator);
      return;
    }

    if (method === "GET" && pathname === "/api/dashboard/activity") {
      if (!requireAdmin(req, res)) return;
      serveDashboardActivityApi(req, res, rotator);
      return;
    }

    if (method === "GET" && pathname === "/login") {
      if (!requireAdmin(req, res)) return;
      trackFeature("hostedLogin");
      serveLoginLanding(res);
      return;
    }

    if (method === "GET" && pathname === "/login-cli") {
      if (!requireAdmin(req, res)) return;
      trackFeature("cliLogin");
      const initialProvider =
        new URL(url, "http://localhost").searchParams.get("provider") || undefined;
      serveCliLogin(res, rotator, initialProvider);
      return;
    }

    if (method === "POST" && pathname === "/api/cli-login") {
      if (!requireAdmin(req, res)) return;
      handleCliLoginApi(req, res, rotator).catch((err) => {
        log(`CLI login error: ${err}`, rotator, "error");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
        }
        res.end(JSON.stringify({ ok: false, error: "Internal login error" }));
      });
      return;
    }

    if (method === "GET" && pathname === "/auth/antigravity/start") {
      if (!requireAdmin(req, res)) return;
      startHostedLogin(req, res);
      return;
    }

    if (method === "GET" && pathname === "/auth/antigravity/callback") {
      handleHostedCallback(req, res, rotator).catch((err) => {
        log(`Hosted callback error: ${err}`, rotator, "error");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
        }
        res.end("<h1>Internal login error</h1>");
      });
      return;
    }

    if (method === "POST" && pathname === "/api/model-access/probe") {
      if (!requireAdmin(req, res)) return;
      void serveAccessProbe(req, res, rotator);
      return;
    }

    if (method === "PUT" && pathname === "/api/model-access/plan") {
      if (!requireAdmin(req, res)) return;
      void serveProviderPlanApi(req, res, rotator.getConfig());
      return;
    }

    if (method === "GET" && pathname === "/api/model-access") {
      if (!requireAdmin(req, res)) return;
      serveModelAccessApi(res, rotator.getConfig(), new URL(req.url ?? "/", "http://localhost").searchParams);
      return;
    }

    if (method === "GET" && pathname === "/api/status") {
      if (!requireAdmin(req, res)) return;
      serveStatusApi(res, rotator);
      return;
    }

    if (method === "GET" && pathname === "/api/config") {
      if (!requireAdmin(req, res)) return;
      serveConfigApi(res, rotator);
      return;
    }

    if (method === "GET" && pathname === "/api/config/export") {
      if (!requireAdmin(req, res)) return;
      serveConfigExportApi(res, rotator);
      return;
    }

    if (method === "POST" && pathname === "/api/benchmark") {
      if (!requireAdmin(req, res)) return;
      if (benchmarkRunning) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Benchmark already running" }));
        return;
      }
      benchmarkRunning = true;
      void serveBenchmarkApi(res, rotator).finally(() => {
        benchmarkRunning = false;
      });
      return;
    }

    if (
      (method === "PUT" && pathname === "/api/config") ||
      (method === "POST" && pathname === "/api/config/import")
    ) {
      if (!requireAdmin(req, res)) return;
      readJsonRequest(req)
        .then((parsed) => {
          const candidate =
            parsed &&
            typeof parsed === "object" &&
            "config" in (parsed as Record<string, unknown>)
              ? (parsed as { config: unknown }).config
              : parsed;
          const validation = validateConfig(candidate);
          if (!validation.ok || !validation.value) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, errors: validation.errors }));
            return;
          }
           return serveConfigImportApi(
             res,
             rotator,
             applyConfigDefaults(validation.value),
          );
        })
        .catch((err) => {
          const isPayloadTooLarge = err instanceof PayloadTooLargeError;
          proxyLogger.warn(`Config import request failed: ${formatError(err)}`);
          res.writeHead(isPayloadTooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: isPayloadTooLarge
                ? "Payload too large"
                : "Invalid config request",
            }),
          );
        });
      return;
    }

    if (method === "GET" && pathname === "/api/events") {
      if (!requireAdmin(req, res)) return;
      // Server-Sent Events for live dashboard
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n"); // keepalive comment
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/enable/")) {
      if (!requireAdmin(req, res)) return;
      const email = decodePathSegment(pathname.slice("/api/enable/".length));
      if (email === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      void serveEnableApi(res, rotator, email);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/disable/")) {
      if (!requireAdmin(req, res)) return;
      const email = decodePathSegment(pathname.slice("/api/disable/".length));
      if (email === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      void serveDisableApi(res, rotator, email);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/quarantine/")) {
      if (!requireAdmin(req, res)) return;
      const email = decodePathSegment(pathname.slice("/api/quarantine/".length));
      if (email === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      void serveQuarantineApi(res, rotator, email);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/restore/")) {
      if (!requireAdmin(req, res)) return;
      const email = decodePathSegment(pathname.slice("/api/restore/".length));
      if (email === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      void serveRestoreApi(res, rotator, email);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/refresh-quota/")) {
      if (!requireAdmin(req, res)) return;
      const email = decodePathSegment(pathname.slice("/api/refresh-quota/".length));
      if (email === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      void serveRefreshQuotaApi(res, rotator, email);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/remove-account/")) {
      if (!requireAdmin(req, res)) return;
      const email = decodePathSegment(
        pathname.slice("/api/remove-account/".length),
      );
      if (email === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      const provider =
        new URL(url, "http://localhost").searchParams.get("provider")?.trim() || undefined;
      void serveRemoveAccountApi(res, rotator, email, provider);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/set-tier/")) {
      if (!requireAdmin(req, res)) return;
      const rest = pathname.slice("/api/set-tier/".length);
      const lastSlash = rest.lastIndexOf("/");
      if (lastSlash < 0) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: "Missing tier. Use /api/set-tier/:email/:tier",
          }),
        );
        return;
      }
      const email = decodePathSegment(rest.slice(0, lastSlash));
      const tier = decodePathSegment(rest.slice(lastSlash + 1));
      if (email === null || tier === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      void serveSetTierApi(res, rotator, email, tier);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/clear-inflight/")) {
      if (!requireAdmin(req, res)) return;
      const rest = pathname.slice("/api/clear-inflight/".length);
      const firstSlash = rest.indexOf("/");
      const email = decodePathSegment(
        firstSlash >= 0 ? rest.slice(0, firstSlash) : rest,
      );
      const modelKey =
        firstSlash >= 0
          ? decodePathSegment(rest.slice(firstSlash + 1))
          : undefined;
      if (email === null || modelKey === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      serveClearInFlightApi(res, rotator, email, modelKey);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/clear-breaker/")) {
      if (!requireAdmin(req, res)) return;
      const rest = pathname.slice("/api/clear-breaker/".length);
      const modelKey =
        rest && rest !== "all" ? decodePathSegment(rest) : undefined;
      if (modelKey === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      void serveClearBreakerApi(res, rotator, modelKey);
      return;
    }

    if (
      method === "POST" &&
      (pathname === "/api/settings/fresh-window-starts/on" ||
        pathname === "/api/settings/fresh-window-starts/off")
    ) {
      if (!requireAdmin(req, res)) return;
      trackFeature("freshWindowToggle");
      void serveFreshWindowStartsApi(res, rotator, pathname.endsWith("/on"));
      return;
    }

    if (
      method === "POST" &&
      pathname.startsWith("/api/account-fresh-window-starts/") &&
      (pathname.endsWith("/on") || pathname.endsWith("/off"))
    ) {
      if (!requireAdmin(req, res)) return;
      const rest = pathname.slice("/api/account-fresh-window-starts/".length);
      const lastSlash = rest.lastIndexOf("/");
      const email = decodePathSegment(rest.slice(0, lastSlash));
      if (email === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      const enabled = rest.slice(lastSlash + 1) === "on";
      void serveAccountFreshWindowStartsApi(res, rotator, email, enabled);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/kickstart/")) {
      if (!requireAdmin(req, res)) return;
      const rest = pathname.slice("/api/kickstart/".length);
      const firstSlash = rest.indexOf("/");
      if (firstSlash >= 0) {
        // /api/kickstart/:email/:modelKey
        const email = decodePathSegment(rest.slice(0, firstSlash));
        const modelKey = decodePathSegment(rest.slice(firstSlash + 1));
        if (email === null || modelKey === null) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
          return;
        }
        serveKickstartApi(res, rotator, email, modelKey);
      } else {
        // /api/kickstart/:email — kickstart all fresh timers
        const email = decodePathSegment(rest);
        if (email === null) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
          return;
        }
        serveKickstartApi(res, rotator, email);
      }
      return;
    }

    if (
      method === "POST" &&
      (pathname === "/api/settings/auto-warmup/on" ||
        pathname === "/api/settings/auto-warmup/off")
    ) {
      if (!requireAdmin(req, res)) return;
      void serveAutoWarmupApi(res, rotator, pathname.endsWith("/on"));
      return;
    }

    if (method === "POST" && pathname === "/api/self-update") {
      if (!requireAdmin(req, res)) return;
      trackFeature("selfUpdate");
      try {
        const result = performSelfUpdate();
        res.writeHead(result.ok ? 200 : 500, {
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify(result));
      } catch {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            message: "Self-update failed. Check the server logs and try again.",
          }),
        );
      }
      return;
    }

    // ── Virtual Keys & Spend Logs API routes ──
    if (method === "POST" && pathname === "/api/keys/generate") {
      if (!requireAdmin(req, res)) return;
      void serveGenerateVirtualKeyApi(req, res);
      return;
    }

    if (method === "GET" && pathname === "/api/keys") {
      if (!requireAdmin(req, res)) return;
      void serveListVirtualKeysApi(res);
      return;
    }

    // Dashboard Models page: providers, provider order and model switches.
    if (pathname === "/api/catalog" || pathname.startsWith("/api/catalog/")) {
      if (!requireAdmin(req, res)) return;
      void serveCatalogApi(req, res, rotator, method ?? "GET", pathname);
      return;
    }

    // Admin-only model catalog used by the dashboard's Generate/Edit
    // Virtual Key modal so every active provider's models (Ollama, OpenCode
    // Zen, OpenAI Codex, Google Antigravity) can be selected.
    if (method === "GET" && pathname === "/api/models") {
      if (!requireAdmin(req, res)) return;
      serveModelsApi(res, rotator);
      return;
    }

    if (pathname.startsWith("/api/keys/")) {
      if (!requireAdmin(req, res)) return;
      const hash = decodePathSegment(pathname.slice("/api/keys/".length));
      if (hash === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid URL encoding" }));
        return;
      }
      if (method === "GET") {
        void serveGetVirtualKeyApi(res, hash);
        return;
      }
      if (method === "PUT") {
        void serveUpdateVirtualKeyApi(req, res, hash);
        return;
      }
      if (method === "DELETE") {
        void serveDeleteVirtualKeyApi(res, hash);
        return;
      }
    }

    if (method === "GET" && pathname === "/api/spend/logs") {
      if (!requireAdmin(req, res)) return;
      void serveGetSpendLogsApi(req, res);
      return;
    }

    if (method === "GET" && pathname === "/api/spend/summary") {
      if (!requireAdmin(req, res)) return;
      void serveGetSpendSummaryApi(req, res);
      return;
    }

    if (method === "GET" && pathname === "/api/spend/by-key") {
      if (!requireAdmin(req, res)) return;
      void serveGetSpendByKeyApi(req, res);
      return;
    }

    if (method === "GET" && pathname === "/api/playground/config") {
      if (!requireAdmin(req, res)) return;
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ maxBodyBytes: getMaxBodyBytes() }));
      return;
    }

    if (method === "POST" && pathname === "/api/playground/audio/transcriptions") {
      void handlePlaygroundAudioTranscriptions(req, res, rotator).catch((err) => {
        log(`Playground audio error: ${err}`, rotator, "error");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Internal transcription error", type: "server_error" } }));
        } else res.destroy();
      });
      return;
    }

    if (method === "POST" && pathname === "/api/playground/chat/completions") {
      void handlePlaygroundChatCompletions(req, res, rotator).catch((err) => {
        log(`Playground compat error: ${err}`, rotator, "error");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Internal playground error", type: "server_error" } }));
        } else res.destroy();
      });
      return;
    }

    // OpenAI-compatible adapter route (additive; does not affect native v1internal route)
    if (method === "GET" && pathname === "/v1/credits") {
      serveServingCreditsApi(req, res, rotator).catch((err) => {
        log(`Serving credits error: ${err}`, rotator, "error");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
        }
        res.end(
          JSON.stringify({
            error: {
              message: "Internal credits error",
              type: "server_error",
            },
          }),
        );
      });
      return;
    }

    if (method === "GET" && pathname === "/v1/models") {
      serveOpenAIModels(res, rotator);
      return;
    }

    if (method === "GET" && pathname === "/v1beta/models") {
      serveGeminiModels(res, rotator);
      return;
    }

    if (method === "POST" && pathname === "/v1/chat/completions") {
      handleOpenAIChatCompletions(req, res, rotator).catch((err) => {
        log(`OpenAI compat error: ${err}`, rotator, "error");
        if (!res.headersSent)
          res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Internal OpenAI compat error",
              type: "server_error",
            },
          }),
        );
      });
      return;
    }

    if (method === "POST" && pathname === "/v1/images/generations") {
      handleOpenAIImagesGenerations(req, res, rotator).catch((err) => {
        log(`OpenAI images error: ${err}`, rotator, "error");
        if (!res.headersSent)
          res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Internal OpenAI images error",
              type: "server_error",
            },
          }),
        );
      });
      return;
    }

    if (method === "POST" && pathname === "/v1/audio/transcriptions") {
      handleOpenAIAudioTranscriptions(req, res, rotator).catch((err) => {
        log(`Audio transcription error: ${err}`, rotator, "error");
        if (!res.headersSent)
          res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Internal audio transcription error",
              type: "server_error",
            },
          }),
        );
      });
      return;
    }

    if (method === "POST" && pathname === "/v1/responses") {
      handleOpenAIResponsesCreate(req, res, rotator).catch((err) => {
        log(`OpenAI responses compat error: ${err}`, rotator, "error");
        if (!res.headersSent)
          res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Internal OpenAI responses compat error",
              type: "server_error",
            },
          }),
        );
      });
      return;
    }

    const responseMatch = pathname.match(
      /^\/v1\/responses\/([^/]+)(?:\/(cancel|input_items))?$/,
    );
    if (responseMatch) {
      const responseId = decodePathSegment(responseMatch[1]);
      if (responseId === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Invalid response id encoding",
              type: "invalid_request_error",
            },
          }),
        );
        return;
      }
      const action = responseMatch[2] || "";
      if (method === "GET" && !action)
        return handleOpenAIResponsesRetrieve(req, res, responseId);
      if (method === "DELETE" && !action)
        return handleOpenAIResponsesDelete(req, res, responseId);
      if (method === "POST" && action === "cancel")
        return handleOpenAIResponsesCancel(req, res, responseId);
      if (method === "GET" && action === "input_items")
        return handleOpenAIResponsesInputItems(req, res, responseId);
    }

    // Anthropic-compatible adapter route (additive; does not affect native v1internal route)
    if (method === "POST" && pathname === "/v1/messages") {
      handleAnthropicMessages(req, res, rotator).catch((err) => {
        log(`Anthropic compat error: ${err}`, rotator, "error");
        if (!res.headersSent)
          res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "server_error",
              message: "Internal Anthropic compat error",
            },
          }),
        );
      });
      return;
    }

    if (method === "POST" && isGeminiGenerateContentPath(pathname)) {
      handleGeminiGenerateContent(req, res, rotator).catch((err) => {
        log(`Gemini compat error: ${err}`, rotator, "error");
        if (!res.headersSent)
          res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Internal Gemini compat error",
              status: "INTERNAL",
            },
          }),
        );
      });
      return;
    }

    // Native Ollama chat route (additive; /api/chat payload shape)
    if (method === "POST" && pathname === "/api/chat") {
      handleProxyRequest(req, res, rotator, scheduleSseBroadcast, true).catch(
        (err) => {
          log(`Unhandled error: ${err}`, rotator, "error");
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
          }
          res.end(JSON.stringify({ error: "Internal proxy error" }));
        },
      );
      return;
    }

    // Proxy route (native Antigravity v1internal)
    if (method === "POST" && url.includes("v1internal")) {
      const operation = pathname.split(":").pop() || "";
      if (isCodeAssistAction(operation)) {
        handleCodeAssistPassthrough(req, res, rotator, operation).catch(
          (err) => {
            log(`Unhandled Code Assist passthrough error: ${err}`, rotator, "error");
            if (!res.headersSent) {
              res.writeHead(500, { "Content-Type": "application/json" });
            }
            res.end(JSON.stringify({ error: "Internal Code Assist proxy error" }));
          },
        );
        return;
      }
      if (
        operation !== "streamGenerateContent" &&
        operation !== "generateContent"
      ) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unsupported v1internal operation" }));
        return;
      }
      handleProxyRequest(req, res, rotator, scheduleSseBroadcast).catch(
        (err) => {
          log(`Unhandled error: ${err}`, rotator, "error");
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
          }
          res.end(JSON.stringify({ error: "Internal proxy error" }));
        },
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  // Upgraded sockets leave the HTTP server's connection tracking, so neither closeAllConnections() nor
  // closeAllAudioWebSockets() alone can end sockets still authenticating or half-closed earlier.
  const audioUpgradeSockets = new Set<Duplex>();
  const serverClosing = new AbortController();

  server.on("upgrade", (req, socket) => {
    if (carriesUsageReadToken(req)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const url = req.url || "";
    const pathname = url.split("?")[0];
    if (
      pathname === "/ws" ||
      pathname === "/ws/audio" ||
      pathname === "/v1/audio/transcriptions/stream" ||
      pathname === "/v1/listen" ||
      pathname.startsWith("/ws/")
    ) {
      if (serverClosing.signal.aborted) {
        socket.destroy();
        return;
      }
      audioUpgradeSockets.add(socket);
      socket.once("close", () => audioUpgradeSockets.delete(socket));
      handleAudioWebSocket(req, socket, rotator, { signal: serverClosing.signal }).catch(() =>
        socket.destroy(),
      );
      return;
    }
    socket.destroy();
  });

  // Node's 300s default requestTimeout aborts valid 600s streams and 240s retry sleeps with 499.
  server.requestTimeout = 0;

  const originalClose = server.close.bind(server);
  server.close = ((callback?: (err?: Error) => void) => {
    serverClosing.abort();
    liveHub.close();
    closeAllAudioWebSockets(serverClosing.signal);
    const forceCloseTimer = setTimeout(() => {
      for (const socket of audioUpgradeSockets) socket.destroy();
    }, WS_SHUTDOWN_CLOSE_GRACE_MS);
    forceCloseTimer.unref?.();
    return originalClose(callback);
  }) as typeof server.close;

  server.on("close", () => {
    closeAllAudioWebSockets(serverClosing.signal);
  });

  server.listen(port, bindHost, () => {
    log(`Listening on ${bindHost}:${port}`, rotator);
    log(`Dashboard: http://localhost:${port}/dashboard`, rotator);
    log(`Audio Stream WS: ws://localhost:${port}/ws`, rotator);
    log(`Hosted login: http://localhost:${port}/login`, rotator);
  });
  return server;
}
