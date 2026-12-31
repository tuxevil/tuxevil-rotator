import { summarizeAutoAccess } from "./auto-access-shadow.js";
import { pruneConversationLinks, CONVERSATION_LINK_STATE_VERSION, CONVERSATION_LINK_TTL_MS, type ConversationLink } from "./conversation-guard.js";
import { evaluateAutoModelAccess, requiresAntigravityAccessPolicy, type AutoAccountScope } from "./auto-model-access.js";
import { primeOllamaContextWindows } from "./providers/ollama/context-window.js";
import {
  type AccountConfig,
  type AccountRuntime,
  type AccountStatus,
  type AntigravitySanction,
  type AccountTier,
  type Config,
  type ProviderQuarantine,
  type HealthScoreBreakdown,
  type ModelQuota,
  type ModelRotationState,
  type PersistedState,
  type RoutingAccountDiagnostic,
  type RoutingModelDiagnostics,
  type RoutingRejectionReason,
  type StatusResponse,
  type TokenBucket,
  type TokenUsageData,
  type TokenUsageTiered,
  getModelPricing,
  QUOTA_USER_AGENT,
  ANTIGRAVITY_ENDPOINTS,
  OLLAMA_TAGS_URL,
  OLLAMA_USER_AGENT,
  TAGS_CACHE_TTL_MS,
  DEFAULT_QUOTA_POLL_INTERVAL_MS,
  MAX_QUOTA_POLL_INTERVAL_MS,
  MIN_QUOTA_POLL_INTERVAL_MS,
  QUOTA_MODEL_KEYS,
  IMAGE_QUOTA_POOL_KEY,
  isImageGenerationModel,
  resolveQuotaModelKey,
  resolveDisplayModelKey,
} from "./types.js";
import { dynamicCatalog } from "./providers/google-antigravity/dynamic-catalog.js";
import { reconcileQuotaRowReset, resolveQuotaSummaryResetTime } from "./quota-reset.js";
import { isDeprecatedAntigravityModel } from "./providers/google-antigravity/deprecated-models.js";
import {
  reportFlagEvent,
  extractFlagReason,
  FLAG_PATTERNS,
  type FlagEventData,
} from "./telemetry.js";
import {
  applyConfigDefaults,
  saveAccountsConfig,
  removeAccountFromConfig,
  removeProviderFromAccountConfig,
  mergeCredentials,
  normalizeAccountConfig,
} from "./account-store.js";
import { getQuotaItemProviderId } from "./providers/credential-helpers.js";
import { isHostedOAuthConfigured } from "./providers/google-antigravity/oauth.js";
import {
  AGY_QUOTA_POOL_CLAUDE,
  AGY_QUOTA_POOL_GEMINI,
  agyModelCatalog,
  resolveAgyQuotaPool,
} from "./providers/antigravity-agy/catalog.js";
import { ANTIGRAVITY_AGY_PROVIDER_ID } from "./providers/antigravity-agy/identity.js";
import { getAgyLanguageServerManager } from "./providers/antigravity-agy/ls-manager.js";
import { getAgyAccountVault } from "./providers/antigravity-agy/vault.js";
import { buildAccountAuthWarning } from "./providers/google-antigravity/aicode-eligibility.js";
import {
  GOOGLE_KICKSTART_ENV,
  isGoogleKickstartEnabled,
} from "./providers/google-antigravity/kickstart-policy.js";
import {
  ANTIGRAVITY_QUARANTINE_PREFIX,
  antigravityQuarantineReason,
  parseAntigravityAccountSanction,
} from "./providers/google-antigravity/account-sanction.js";
import type { RequestBody } from "./proxy.js";
import { UsagePredictor, type ExhaustionPrediction } from "./providers/ollama/prediction.js";
import { fetchWithRetry } from "./fetch-with-retry.js";
import type { RequestInitWithDispatcher } from "./fetch-with-retry.js";
import { getOllamaApiKey } from "./providers/ollama/credentials.js";
import {
  DEFAULT_PROVIDER,
  getProviderAdapter,
  getProviderForAccount,
  hasCredential,
  getProviderProjectId,
  primaryProviderId,
  findProviderForModel,
  getProviderIdForPoolKey,
  isKnownProvider,
  isOllamaQuotaPoolKey,
  PROVIDER_ORDER,
} from "./providers/registry.js";
import type { QuotaFetchContext } from "./providers/adapter.js";
import {
  isProviderModelOff,
  isProviderTurnedOff,
  listCatalogModels,
  parseModelKey,
  resolveProviderOrder,
  routedProviderId,
  setAutoEnableNewModels as autoEnablePatch,
  setModelsTurnedOff,
  setProviderTurnedOff,
  type CatalogModel,
} from "./model-catalog.js";
import { getModelCatalogRevision } from "./model-catalog-revision.js";
import { applyConfigOverrides } from "./config-overrides.js";
import { planEffortRouteDelete, planEffortRouteSave, type EffortRoutePlan } from "./effort-routing.js";
import { logger } from "./logger.js";
import { getAccountProxyDispatcher } from "./providers/proxy-dispatcher.js";
import {
  fetchCodexCatalog,
  getCodexModels,
  isCodexRequestModel,
  isCodexProviderModelId,
  setDiscoveredCodexModels,
  type CodexModel,
} from "./providers/openai-codex/catalog.js";
import { CodexOAuthError } from "./providers/openai-codex/oauth.js";
import { CODEX_QUOTA_MODEL_KEY } from "./providers/openai-codex/quota.js";
import { OPENCODE_ZEN_PROVIDER_ID } from "./providers/opencode-zen/credentials.js";
import { discoverOpenCodeZenModels } from "./providers/opencode-zen/discovery.js";
import { getUpdateInfo } from "./version-check.js";
import { getNotifications } from "./notification-poller.js";
import { getConfiguredAdminToken } from "./admin-auth.js";
import { getProxyExposureWarning, isRunningInContainer } from "./exposure.js";
import {
  getCachedState,
  setCachedState,
  getCachedTokenUsage,
  setCachedTokenUsage,
} from "./db-store.js";
import { isRedactedSecret, redactTypeSafeRoutingInConfig } from "./token-encryption.js";
import {
  classifyRateLimitReason,
  parseRetryAfterMs,
  RESOURCE_EXHAUSTED_FALLBACK_MS,
} from "./rate-limit-parser.js";
import {
  getAccountIdentity,
  getCredentialGeneration,
  getCredentialGenerationFingerprint,
  getProviderCredentialDetails,
} from "./account-identity.js";

export {
  getAccountIdentity,
  getCredentialGeneration,
  getProviderCredentialDetails,
} from "./account-identity.js";

export function areAccountIdentitiesCompatible(
  incomingConfig: AccountConfig,
  existingConfig: AccountConfig,
): boolean {
  const normInc = normalizeAccountConfig(incomingConfig);
  const normExt = normalizeAccountConfig(existingConfig);
  if (normInc.email.toLowerCase().trim() !== normExt.email.toLowerCase().trim()) {
    return false;
  }

  const incCreds = normInc.credentials ?? [];
  const extCreds = normExt.credentials ?? [];

  let hadOverlap = false;
  for (const inc of incCreds) {
    const ext = extCreds.find((c) => c.provider === inc.provider);
    if (ext) {
      hadOverlap = true;
      const incDetails = getProviderCredentialDetails(normInc, inc);
      const extDetails = getProviderCredentialDetails(normExt, ext);

      if (incDetails.projectId && extDetails.projectId && incDetails.projectId !== extDetails.projectId) {
        return false;
      }
      if (incDetails.providerAccountId && extDetails.providerAccountId && incDetails.providerAccountId !== extDetails.providerAccountId) {
        return false;
      }
      if (!incDetails.projectId && !extDetails.projectId && !incDetails.providerAccountId && !extDetails.providerAccountId) {
        if (incDetails.secret && extDetails.secret && incDetails.secret !== extDetails.secret) {
          return false;
        }
      }
    }
  }

  if (hadOverlap) {
    return true;
  }

  const incDef = getProviderCredentialDetails(normInc, { provider: DEFAULT_PROVIDER });
  const extDef = getProviderCredentialDetails(normExt, { provider: DEFAULT_PROVIDER });
  if (incDef.projectId && extDef.projectId && incDef.projectId !== extDef.projectId) {
    return false;
  }
  if (incDef.providerAccountId && extDef.providerAccountId && incDef.providerAccountId !== extDef.providerAccountId) {
    return false;
  }
  if (!incDef.projectId && !extDef.projectId && !incDef.providerAccountId && !extDef.providerAccountId) {
    if (incDef.secret && extDef.secret && incDef.secret !== extDef.secret) {
      return false;
    }
  }

  return true;
}

const rotatorLogger = logger.child("rotator");
const IN_CONTAINER = isRunningInContainer();

const PAID_ACCOUNT_TIERS: ReadonlySet<AccountTier> = new Set([
  "ultra",
  "pro",
  "plus",
  "max",
  "team",
]);

function isPaidAccountConfig(config: AccountConfig): boolean {
  if (config.tier && config.tier !== "unknown") {
    return PAID_ACCOUNT_TIERS.has(config.tier);
  }
  return config.type === "pro";
}

function currentUtcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function nextUtcDayStartMs(now = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + 1,
  );
}

function projectModelKey(projectId: string, modelKey: string): string {
  return `${projectId}::${modelKey}`;
}

/**
 * Both Antigravity frontends talk to the same Google service/account, so a
 * Terms of Service sanction observed through either one quarantines both —
 * but never sibling providers such as openai-codex.
 */
const ANTIGRAVITY_FAMILY_PROVIDERS: readonly string[] = [
  DEFAULT_PROVIDER,
  ANTIGRAVITY_AGY_PROVIDER_ID,
];

const REQUEST_QUEUE_TIMEOUT_MS = 300_000;
// Node clamps delays above the signed 32-bit millisecond limit to 1ms. Long
// provider cooldowns (for example Codex weekly resets) must be rechecked in
// safe-sized timer slices instead of creating a hot timer loop.
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

interface AccountRequestWaiter {
  queueKey: string;
  model?: string;
  providerId?: string;
  autoScope?: AutoAccountScope;
  signal?: AbortSignal;
  timer: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  onLease?: (modelKey: string) => void;
  resolve: (account: AccountRuntime | null) => void;
  reject: (error: unknown) => void;
}

// Reverse map: upstream model → the quota pool key it primarily represents (for deduplication).
const QUOTA_POOL_FOR_KICKSTART_MODEL: Record<string, string> = {
  "gpt-oss-120b-medium": "claude",
  "claude-sonnet-5-5-low": "claude",
  "claude-sonnet-5-5-medium": "claude",
  "claude-sonnet-4-6": "claude",
  "gemini-3.8-flash-tiered": "gemini",
  "gemini-3.8-flash": "gemini",
  "gemini-3-flash": "gemini",
  "gpt-5.6-luna": CODEX_QUOTA_MODEL_KEY,
  // Legacy manual kickstart compatibility. New Ollama quota polling/routes
  // use `monthly`; this alias is only for callers that still name `session`.
  "gpt-oss:20b": "session",
};

function describeKickstartAuthFailure(status: number, upstreamModel: string, body: string): {
  description: string;
  accountEnforcement: boolean;
} {
  let message = "";
  let reason = "";
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown; details?: Array<{ reason?: unknown }> } };
    if (typeof parsed.error?.message === "string") message = parsed.error.message;
    const detail = parsed.error?.details?.find((entry) => typeof entry.reason === "string");
    if (typeof detail?.reason === "string") reason = detail.reason;
  } catch {
    message = body;
  }
  const detailText = [message.slice(0, 200), reason ? `(${reason.slice(0, 80)})` : ""]
    .filter(Boolean).join(" ");
  const accountEnforcement = status === 401 ||
    /verif|infring|suspend|abus|terminat|violat|banned|account.*policy/i.test(`${message} ${reason}`);
  return {
    description: `kickstart ${status} on ${upstreamModel}${detailText ? `: ${detailText}` : ""}`,
    accountEnforcement,
  };
}

// Rank 3 in getTierRank (ultra 0, pro 1, plus 2, free 3); sticky-quota prefers it.
const FREE_TIER_RANK = 3;

export class AccountRotator {
  private accounts: AccountRuntime[] = [];
  // Per-model active account tracking
  private modelState = new Map<string, ModelRotationState>();
  // Fallback for requests where model can't be resolved
  private defaultIndex = 0;
  private static readonly MAX_SWITCH_COOLDOWN_QUEUE_WAIT_MS = 120_000;
  private static readonly MAX_ON_DEMAND_AGY_OWNERSHIP_PROBES = 3;
  private static readonly AGY_OWNERSHIP_PROBE_RETRY_COOLDOWN_MS = 60_000;
  private startTime = Date.now();
  private quotaPollTimer: ReturnType<typeof setTimeout> | null = null;
  private quotaInitialPollTimer: ReturnType<typeof setTimeout> | null = null;
  private quotaPollingStopped = false;
  private quotaPolls = new WeakMap<AccountRuntime, Promise<boolean>>();
  private agyOwnershipProbeAttemptedAt = new WeakMap<AccountRuntime, number>();
  private quotaRepollRequested = new WeakSet<AccountRuntime>();
  private quotaRepollIncludeAgy = new WeakSet<AccountRuntime>();
  private quotaRepollForceCooldownSync = new WeakSet<AccountRuntime>();
  private quotaRepollFullAgy = new WeakSet<AccountRuntime>();
  private quotaRepollForceRefresh = new WeakSet<AccountRuntime>();
  private quotaPollCycle: Promise<void> | null = null;
  private lastServeQuotaRefreshAt = new WeakMap<AccountRuntime, number>();
  private static readonly SERVE_QUOTA_REFRESH_DEBOUNCE_MS = 60_000;
  private lastProviderActivity = new Map<string, { accountId: string; email: string; at: number }>();
  private providerSwitchCooldownUntil = new Map<string, number>();
  private modelScopedFallbackState = new Map<
    string,
    {
      poolKey: string;
      activeAccountId: string;
      stickyAccountId?: string;
      quotaAtRotationStart: number;
      requestsOnActiveAccount: number;
    }
  >();
  private activeSwitchScopesByLease = new Map<string, string[]>();
  private lastSwitchScopeByAccountPool = new Map<string, string>();
  private inFlightRefreshes = new WeakMap<AccountRuntime, Map<string, Promise<void>>>();
  private requestCursorIndex = -1;
  private requestWaiters: AccountRequestWaiter[] = [];
  private drainingRequestWaiters = false;
  private requestWaiterDrainRequested = false;
  private requestWaiterWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private requestWaiterWakeAt = 0;
  private protectivePauseUntil = 0;
  // Conversation fingerprint -> account email that served it; a different account must wait for compaction.
  private conversationLinks: Record<string, ConversationLink> = {};
  private protectivePauseReason: string | null = null;
  private allowFreshWindowStarts = true;
  private recentEvents: StatusResponse["recentEvents"] = [];
  private static readonly RECENT_EVENT_LIMIT = 40;
  private tokenBuckets: TokenUsageTiered = {
    minutes: [],
    hours: [],
    days: [],
    months: [],
  };
  private latencyRecords: Map<string, { ttfbMs: number; totalMs: number }[]> =
    new Map();
  private static readonly MAX_LATENCY_RECORDS = 200;
  private requestLog: StatusResponse["requestLog"] = [];
  private ollamaModels = new Set<string>();
  private codexModels = new Set<string>(getCodexModels().map((model) => model.id));
  private agyModels = new Set<string>();
  private readonly usagePredictor = new UsagePredictor();
  private lastOllamaCatalogFetch = 0;
  private lastCodexCatalogFetch = 0;
  private codexCatalogFetch: Promise<void> | null = null;
  private lastOpenCodeZenCatalogFetch = 0;
  private openCodeZenCatalogFetch: Promise<void> | null = null;

  setOllamaModels(models: string[]): void {
    this.ollamaModels = new Set(models.map((m) => m.trim()).filter(Boolean));
    this.requestWaiterDrain();
  }

  getOllamaModels(): string[] {
    return [...this.ollamaModels];
  }

  hasActiveProvider(providerId: string): boolean {
    if (isProviderTurnedOff(this.config, providerId)) return false;
    return this.accounts.some(
      (account) =>
        !account.disabled &&
        !account.flagged &&
        hasCredential(account.config, providerId) &&
        !account.disabledProviders?.includes(providerId),
    );
  }

  /** Turned off on the Models page, for every account or for this one. */
  isProviderOffForAccount(account: AccountRuntime, providerId: string): boolean {
    return (
      isProviderTurnedOff(this.config, providerId) ||
      (account.disabledProviders?.includes(providerId) ?? false)
    );
  }

  /**
   * Exposes only aggregate routing health to the optional Jev selector.
   * Account identities and credentials stay inside the rotator.
   */
  getAutoRoutingEvidenceStatus(model: string, providerId: string) {
    const key=this.resolvePoolKeyForModel(model,providerId);
    const now=Date.now(),policy=this.config.routingPolicy||"timer-first";
    const accounts=key?this.accounts.filter(a=>!this.getRoutingRejectionForModel(a,key,now,policy)).map(a=>a.config):[];
    return summarizeAutoAccess(accounts,providerId,model);
  }

  /**
   * Applies account/model access policy only to operationally routable accounts.
   * Keep this separate from candidate health so dashboards continue to report
   * provider availability independently of plan eligibility.
   */
  getAutoRoutingAccessStatus(model: string, providerId: string): {
    eligible: boolean;
    reason?: string;
  } {
    const poolKey = this.resolvePoolKeyForModel(model, providerId);
    if (!poolKey) return { eligible: true };
    const now = Date.now();
    const policy = this.config.routingPolicy || "timer-first";
    let operationalAccounts = 0;
    let firstReason: string | undefined;
    for (const account of this.accounts) {
      if (this.getRoutingRejectionForModel(account, poolKey, now, policy)) continue;
      operationalAccounts++;
      const access = this.evaluateModelAccess(account.config, providerId, model);
      if (access.eligible) return { eligible: true };
      firstReason ??= access.reason;
    }
    // Availability is reported by getAutoRoutingCandidateStatus. If no
    // account is operational, this method has no access denial to add.
    if (operationalAccounts === 0) return { eligible: true };
    return { eligible: false, ...(firstReason ? { reason: firstReason } : {}) };
  }

  getAutoRoutingCandidateStatus(
    model: string,
    providerId: string,
  ): {
    available: boolean;
    operationalScore: number;
    poolKey: string;
    reason?: string;
  } {
    const poolKey = this.resolvePoolKeyForModel(model, providerId);
    if (!poolKey) {
      return { available: false, operationalScore: 0, poolKey: model, reason: "unknown-provider" };
    }
    const now = Date.now();
    const policy = this.config.routingPolicy || "timer-first";
    let bestScore = 0;
    let available = false;
    let firstReason: string | undefined;
    for (const account of this.accounts) {
      const rejection = this.getRoutingRejectionForModel(
        account,
        poolKey,
        now,
        policy,
      );
      if (rejection) {
        firstReason ??= rejection.detail;
        continue;
      }
      available = true;
      const quota = this.getModelQuota(account, poolKey);
      const quotaScore = quota < 0 ? 0.5 : Math.max(0, Math.min(1, quota / 100));
      const capacity = Math.max(1, this.config.maxConcurrentRequestsPerAccount ?? 5);
      const loadScore = Math.max(0, Math.min(1, 1 - account.inFlightRequests / capacity));
      const healthScore = this.getHealthScoreBreakdown(account, now).score;
      bestScore = Math.max(bestScore, 0.55 * healthScore + 0.3 * quotaScore + 0.15 * loadScore);
    }
    return {
      available,
      operationalScore: bestScore,
      poolKey,
      ...(available ? {} : { reason: firstReason ?? "no-routable-account" }),
    };
  }

  setCodexModels(models: string[]): void {
    this.codexModels = new Set(
      models
        .map((model) => model.trim())
        .filter((model): model is string => isCodexProviderModelId(model)),
    );
    this.requestWaiterDrain();
  }

  getCodexModels(): string[] {
    return [...this.codexModels];
  }

  setAgyModels(models: string[]): void {
    this.agyModels = new Set(models.map((m) => m.trim()).filter(Boolean));
    this.requestWaiterDrain();
  }

  getAgyModels(): string[] {
    return [...this.agyModels];
  }

  private isAgyAccountEligible(account: AccountRuntime): boolean {
    return (
      !account.disabled &&
      !account.flagged &&
      hasCredential(account.config, ANTIGRAVITY_AGY_PROVIDER_ID) &&
      !account.invalidProviders?.[ANTIGRAVITY_AGY_PROVIDER_ID] &&
      !this.isProviderOffForAccount(account, ANTIGRAVITY_AGY_PROVIDER_ID)
    );
  }

  /**
   * Under quota-aware policies (`sticky-quota` / `sequential-quota`), only one
   * account per AGY pool receives traffic until exhausted. Scoping bulk AGY
   * quota polls to those active serving accounts avoids spawning idle
   * `language_server` workers for dormant accounts.
   */
  private getActiveAgyPollTargets(now = Date.now()): Set<AccountRuntime> | null {
    if (!this.isQuotaAwarePolicy()) return null;

    const targets = new Set<AccountRuntime>();
    for (const poolKey of [AGY_QUOTA_POOL_GEMINI, AGY_QUOTA_POOL_CLAUDE]) {
      for (const fallbackState of this.modelScopedFallbackState.values()) {
        if (fallbackState.poolKey !== poolKey) continue;
        const fallbackAcc = this.accounts[this.resolveAccountIndexByIdentity(fallbackState.activeAccountId)];
        if (
          fallbackAcc &&
          this.isAgyAccountEligible(fallbackAcc) &&
          this.getModelQuota(fallbackAcc, poolKey) !== 0
        ) {
          targets.add(fallbackAcc);
        }
      }

      const mState = this.modelState.get(poolKey);
      const active =
        mState !== undefined ? this.accounts[mState.activeAccountIndex] : undefined;
      if (
        active &&
        this.isAgyAccountEligible(active) &&
        this.getModelQuota(active, poolKey) !== 0
      ) {
        targets.add(active);
        continue;
      }

      const next = this.pickBestModelAccount(poolKey, now);
      if (next && this.isAgyAccountEligible(next)) {
        targets.add(next);
        continue;
      }

      // If all candidates are spent, re-poll any exhausted AGY account whose
      // reset window has already elapsed so it can recover.
      for (const acc of this.accounts) {
        if (!this.isAgyAccountEligible(acc)) continue;
        const row = this.findAccountQuotaRow(acc, poolKey);
        if (row && row.percentRemaining === 0 && row.resetTime) {
          const resetAt = new Date(row.resetTime).getTime();
          if (Number.isFinite(resetAt) && resetAt <= now) {
            targets.add(acc);
          }
        }
      }
    }

    for (const acc of this.accounts) {
      if (acc.inFlightRequests > 0 && this.isAgyAccountEligible(acc)) {
        targets.add(acc);
      }
    }

    if (targets.size === 0 && agyModelCatalog.getModelIds().length === 0) {
      const first = this.accounts.find((acc) => this.isAgyAccountEligible(acc));
      if (first) targets.add(first);
    }

    return targets;
  }

  private hasEligibleProviderOtherThan(
    account: AccountRuntime,
    excludedProviderId: string,
  ): boolean {
    const providerIds = new Set<string>(
      (account.config.credentials ?? []).map((c) => c.provider),
    );
    if (providerIds.size === 0) providerIds.add(primaryProviderId(account.config));
    for (const pid of providerIds) {
      if (pid === excludedProviderId) continue;
      if (account.invalidProviders?.[pid]) continue;
      if (this.isProviderOffForAccount(account, pid)) continue;
      return true;
    }
    return false;
  }

  async primeAgyCatalog(): Promise<void> {
    const eligible = this.accounts.filter((candidate) =>
      this.isAgyAccountEligible(candidate),
    );
    if (eligible.length === 0) return;
    const targets = this.getActiveAgyPollTargets(Date.now());
    const ordered = [...(targets ? [...targets] : []), ...eligible].filter(
      (account, index, arr) => arr.indexOf(account) === index,
    );
    const previous = JSON.stringify([...this.agyModels]);
    for (const target of ordered.slice(0, 3)) {
      try {
        await getProviderAdapter("antigravity-agy").fetchQuota(target, {
          log: (message) => this.log(message),
          markFlagged: () => {},
          reportQuotaPollFlag: () => {},
          markProviderInvalid: (acc, providerId, reason) =>
            this.markProviderInvalid(acc, providerId, reason),
          setProviderCooldown: (acc, providerId, durationMs) =>
            this.setProviderCooldown(acc, providerId, durationMs),
        });
        const ids = agyModelCatalog.getModelIds();
        if (ids.length > 0) {
          this.setAgyModels(ids);
          if (JSON.stringify(ids) !== previous) {
            this.scheduleStateSave();
          }
          return;
        }
      } catch (err) {
        this.log(
          `${target.config.email}: antigravity-agy catalog prime skipped: ${err instanceof Error ? err.message : String(err)}`,
          "warn",
        );
      }
    }
  }

  primeCodexCatalog(): Promise<void> {
    return this.refreshCodexCatalogOnce(true);
  }

  private refreshCodexCatalogOnce(force = false): Promise<void> {
    if (this.codexCatalogFetch) return this.codexCatalogFetch;
    const now = Date.now();
    if (!force && now - this.lastCodexCatalogFetch < TAGS_CACHE_TTL_MS) return Promise.resolve();
    const accounts = this.accounts.filter(
      (candidate) => hasCredential(candidate.config, "openai-codex") &&
        !candidate.disabled && !candidate.flagged &&
        !candidate.invalidProviders?.["openai-codex"] &&
        !this.isProviderOffForAccount(candidate, "openai-codex"),
    );
    if (accounts.length === 0) return Promise.resolve();
    this.lastCodexCatalogFetch = now;
    this.codexCatalogFetch = (async () => {
      const merged = new Map<string, CodexModel>();
      // Plans expose different catalogs. Query all eligible accounts, limiting
      // concurrency so a large pool does not burst token refreshes or discovery.
      for (let offset = 0; offset < accounts.length; offset += 4) {
        const results = await Promise.allSettled(accounts.slice(offset, offset + 4).map(async (account) => {
          await this.ensureValidTokenForProvider(account, "openai-codex");
          return fetchCodexCatalog(account);
        }));
        for (const result of results) {
          if (result.status !== "fulfilled") continue;
          for (const model of result.value) {
            // A restricted account's base fallback must not overwrite metadata
            // discovered through another account with access to the model.
            if (model.source === "discovered" || !merged.has(model.id)) merged.set(model.id, model);
          }
        }
      }
      if (merged.size > 0) {
        const models = [...merged.values()];
        setDiscoveredCodexModels(models.filter((model) => model.source === "discovered"));
        this.setCodexModels(models.map((model) => model.id));
      }
    })().finally(() => {
      this.codexCatalogFetch = null;
    });
    return this.codexCatalogFetch;
  }

  /** Fetch the Ollama Cloud catalog once at startup so provider-aware routing and /v1/models work before the first quota poll. */
  primeOllamaCatalog(): Promise<void> {
    return this.refreshOllamaCatalogOnce();
  }

  /** Fetch the OpenCode Zen catalog once at startup so free and paid models are routable before the first quota poll. */
  primeOpenCodeZenCatalog(): Promise<void> {
    return this.refreshOpenCodeZenCatalogOnce(true);
  }

  private refreshOpenCodeZenCatalogOnce(force = false): Promise<void> {
    if (this.openCodeZenCatalogFetch) return this.openCodeZenCatalogFetch;
    const now = Date.now();
    if (!force && now - this.lastOpenCodeZenCatalogFetch < TAGS_CACHE_TTL_MS) {
      return Promise.resolve();
    }
    const account = this.accounts.find(
      (candidate) =>
        hasCredential(candidate.config, OPENCODE_ZEN_PROVIDER_ID) &&
        !candidate.disabled &&
        !candidate.flagged &&
        !candidate.invalidProviders?.[OPENCODE_ZEN_PROVIDER_ID] &&
        !this.isProviderOffForAccount(candidate, OPENCODE_ZEN_PROVIDER_ID),
    );
    // Background quota polls skip outbound Zen fetches when no Zen account is active;
    // startup and manual refreshes (force=true) still learn the public catalog.
    if (!force && !account) return Promise.resolve();
    this.lastOpenCodeZenCatalogFetch = now;
    // The endpoint is public; without an account we still learn the catalog.
    this.openCodeZenCatalogFetch = discoverOpenCodeZenModels(account)
      .then(() => undefined)
      .finally(() => {
        this.openCodeZenCatalogFetch = null;
      });
    return this.openCodeZenCatalogFetch;
  }

    private async refreshOllamaCatalogOnce(): Promise<void> {
    const now = Date.now();
    if (now - this.lastOllamaCatalogFetch < TAGS_CACHE_TTL_MS) return;
    const ollamaAccount = this.accounts.find(
      (a) =>
        hasCredential(a.config, "ollama") &&
        !a.disabled &&
        !a.flagged,
    );
    if (!ollamaAccount || typeof getOllamaApiKey(ollamaAccount.config) !== "string") {
      return;
    }
    this.lastOllamaCatalogFetch = now;
    try {
      const response = await fetchWithRetry(OLLAMA_TAGS_URL, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${getOllamaApiKey(ollamaAccount.config) ?? ""}`,
          "User-Agent": OLLAMA_USER_AGENT,
        },
        timeoutMs: 8000,
      });
      if (!response.ok) return;
      const data = (await response.json()) as {
        models?: Array<{ name?: string; model?: string }>;
      };
      const names = (data.models ?? [])
        .map((m) => m.name ?? m.model ?? "")
        .filter(Boolean);
      if (names.length > 0) {
        this.setOllamaModels(names);
        void primeOllamaContextWindows(names, ollamaAccount).catch(() => {});
      }
    } catch {
      // Catalog refresh is non-fatal
    }
  }

  private static readonly MAX_REQUEST_LOG = 200;
  private safetyDay = currentUtcDay();
  private projectRequests: Record<string, number> = {};
  private projectModelBreakers: Record<string, number> = {};
  private modelBreakers: Record<string, number> = {};
  private provider429Events: Array<{
    ts: number;
    projectId: string;
    modelKey: string;
    account: string;
  }> = [];
  private routingDiagnostics: Record<string, RoutingModelDiagnostics> = {};
  private routingWarningLastLoggedAt = new Map<string, number>();
  private static readonly ROUTING_WARNING_DEDUP_MS = 60_000;
  // sticky-quota waits out shorter cooldowns on the shared account instead of switching.
  private static readonly SHARED_ACCOUNT_SHORT_COOLDOWN_MS = 10 * 60 * 1000;
  private autoWarmupEnabled = false;
  private readonly kickstartDeniedUntil = new Map<
    string,
    { until: number; status: number; reason: string }
  >();
  // Debounced state writer: batches multiple saveState() calls within a 1s window
  // to a single disk write. Hot paths (markError, recordRequest, etc.) call
  // scheduleStateSave() instead of saveState() to avoid blocking the event loop.
  private stateSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly STATE_SAVE_DEBOUNCE_MS = 1_000;
  private stateSaveInflight: Promise<void> | null = null;
  private stateSavePending = false;
  // Debounced token-usage writer: same pattern as state. Debounce window is
  // longer (2s) because token-usage writes include the minute/hour/day
  // consolidation pass and the JSON can be tens of KB.
  private tokenUsageSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly TOKEN_USAGE_SAVE_DEBOUNCE_MS = 2_000;
  private tokenUsageSaveInflight = false;
  private tokenUsageSavePending = false;

  constructor(private config: Config) {
    this.config = applyConfigDefaults(config);
    this.initAccounts();
    this.loadState();
    this.reconcileDynamicCatalog();
    this.startQuotaPolling();
  }

  private reconcileDynamicCatalog(): void {
    dynamicCatalog.retainAccounts(
      this.accounts
        .filter(
          (account) =>
            !account.disabled &&
            !account.flagged &&
            !account.invalidProviders?.[DEFAULT_PROVIDER] &&
            hasCredential(account.config, DEFAULT_PROVIDER),
        )
        .map((account) => ({
          id: getAccountIdentity(account),
          generation: getCredentialGeneration(account, DEFAULT_PROVIDER),
        })),
    );
  }

  private initAccounts(): void {
    this.accounts = this.config.accounts.map((config) => ({
      config,
      accessToken: null,
      tokenExpires: 0,
      requestsSinceRotation: 0,
      totalRequests: 0,
      cooldownsByModel: {},
      quotaExhaustedAt: 0,
      quota: [],
      lastQuotaPoll: 0,
      lastUsed: 0,
      lastError: null,
      consecutiveErrors: 0,
      disabled: false,
      flagged: false,
      inFlightRequests: 0,
      inFlightByModel: {},
      allowFreshWindowStartsOverride: false,
      dailyRequestCount: 0,
      dailyRequestDay: currentUtcDay(),
      healthScore: 1,
      tokenBucket: {
        tokens: Math.max(
          0,
          Math.min(
            this.config.tokenBucketInitialTokens ?? 50,
            this.config.tokenBucketMaxTokens ?? 50,
          ),
        ),
        lastRefillAt: Date.now(),
      },
    }));
    this.refreshHealthScores();
  }

  private isTokenBucketEnabled(): boolean {
    return !!this.config.tokenBucketEnabled;
  }

  private getTokenBucketCapacity(): number {
    return Math.max(1, this.config.tokenBucketMaxTokens ?? 50);
  }

  private getTokenBucketRefillPerMinute(): number {
    return Math.max(0.0001, this.config.tokenBucketRefillPerMinute ?? 6);
  }

  private refillTokenBucket(account: AccountRuntime, now: number): void {
    const capacity = this.getTokenBucketCapacity();
    if (!this.isTokenBucketEnabled()) {
      account.tokenBucket.tokens = capacity;
      account.tokenBucket.lastRefillAt = now;
      return;
    }
    const elapsedMinutes =
      Math.max(0, now - account.tokenBucket.lastRefillAt) / 60_000;
    if (elapsedMinutes <= 0) return;
    account.tokenBucket.tokens = Math.min(
      capacity,
      account.tokenBucket.tokens +
        elapsedMinutes * this.getTokenBucketRefillPerMinute(),
    );
    account.tokenBucket.lastRefillAt = now;
  }

  private getTokenBucketSnapshot(
    account: AccountRuntime,
    now: number,
  ): {
    enabled: boolean;
    tokens: number;
    capacity: number;
    nextRefillInMs: number;
  } {
    const capacity = this.getTokenBucketCapacity();
    if (!this.isTokenBucketEnabled()) {
      return { enabled: false, tokens: capacity, capacity, nextRefillInMs: 0 };
    }
    this.refillTokenBucket(account, now);
    const tokens = Math.max(0, Math.min(capacity, account.tokenBucket.tokens));
    if (tokens >= 1) {
      return { enabled: true, tokens, capacity, nextRefillInMs: 0 };
    }
    const tokensNeeded = 1 - tokens;
    const nextRefillInMs = Math.ceil(
      (tokensNeeded / this.getTokenBucketRefillPerMinute()) * 60_000,
    );
    return {
      enabled: true,
      tokens,
      capacity,
      nextRefillInMs: Math.max(0, nextRefillInMs),
    };
  }

  private consumeTokenBucket(account: AccountRuntime, now: number): boolean {
    if (!this.isTokenBucketEnabled()) return true;
    this.refillTokenBucket(account, now);
    if (account.tokenBucket.tokens < 1) return false;
    account.tokenBucket.tokens = Math.max(0, account.tokenBucket.tokens - 1);
    account.tokenBucket.lastRefillAt = now;
    return true;
  }

  private refundTokenBucket(account: AccountRuntime, now: number): void {
    if (!this.isTokenBucketEnabled()) return;
    this.refillTokenBucket(account, now);
    account.tokenBucket.tokens = Math.min(
      this.getTokenBucketCapacity(),
      account.tokenBucket.tokens + 1,
    );
    account.tokenBucket.lastRefillAt = now;
  }

  private loadState(): void {
    const state = getCachedState();
    if (!state) {
      this.loadTokenUsage();
      return;
    }

    try {
      let prunedDeprecatedModels = false;
      let migratedProviderQuarantines = false;
      dynamicCatalog.restoreDiscoveredQuotaPools(state.dynamicModelQuotaPools);
      dynamicCatalog.restorePersistedModelOwnership(
        state.dynamicModelOwnership,
        this.accounts
          .filter((account) => hasCredential(account.config, DEFAULT_PROVIDER))
          .map((account) => ({
            id: getAccountIdentity(account),
            credentialGenerationFingerprint:
              getCredentialGenerationFingerprint(account, DEFAULT_PROVIDER),
          })),
      );
      dynamicCatalog.restorePersistedSnapshots(state.dynamicModelSnapshots,
        this.accounts.filter((account) => hasCredential(account.config, DEFAULT_PROVIDER)).map((account) => ({
          id: getAccountIdentity(account),
          credentialGenerationFingerprint: getCredentialGenerationFingerprint(account, DEFAULT_PROVIDER),
        })),
      );
      const agyAccountIds = this.accounts
        .filter(
          (account) =>
            !account.disabled &&
            !account.flagged &&
            !account.invalidProviders?.[ANTIGRAVITY_AGY_PROVIDER_ID] &&
            hasCredential(account.config, ANTIGRAVITY_AGY_PROVIDER_ID),
        )
        .map((account) => getAccountIdentity(account));
      if (
        Array.isArray(state.agyModelCatalog) &&
        state.agyModelCatalog.length > 0 &&
        agyAccountIds.length > 0
      ) {
        agyModelCatalog.updateModels(state.agyModelCatalog);
        agyModelCatalog.restorePersistedAccountOwnership(state.agyModelOwnership, agyAccountIds);
        this.setAgyModels(agyModelCatalog.getModelIds());
      } else if (state.agyModelOwnership && agyAccountIds.length > 0) {
        agyModelCatalog.restorePersistedAccountOwnership(state.agyModelOwnership, agyAccountIds);
      }
      // Load per-model account assignments
      if (state.modelAccounts) {
        for (const [model, idx] of Object.entries(state.modelAccounts)) {
          if (isDeprecatedAntigravityModel(model)) {
            prunedDeprecatedModels = true;
            continue;
          }
          this.modelState.set(model, {
            activeAccountIndex: Math.min(idx, this.accounts.length - 1),
            stickyAccountIndex:
              state.modelStickyAccounts?.[model] !== undefined
                ? Math.min(
                    state.modelStickyAccounts[model],
                    this.accounts.length - 1,
                  )
                : undefined,
            quotaAtRotationStart: -1,
            requestsOnActiveAccount: state.modelRequestCounts?.[model] ?? 0,
          });
        }
      }
      // Legacy fallback
      if (state.currentIndex !== undefined) {
        this.defaultIndex = Math.min(
          state.currentIndex,
          this.accounts.length - 1,
        );
      }
      this.protectivePauseUntil = state.protectivePauseUntil ?? 0;
      this.protectivePauseReason = state.protectivePauseReason ?? null;
      this.allowFreshWindowStarts = state.allowFreshWindowStarts ?? true;
      this.autoWarmupEnabled = state.autoWarmupEnabled ?? false;
      this.safetyDay = state.safety?.day ?? currentUtcDay();
      this.projectRequests = state.safety?.projectRequests ?? {};
      this.projectModelBreakers = state.safety?.projectModelBreakers ?? {};
      this.modelBreakers = state.safety?.modelBreakers ?? {};
      this.provider429Events = state.safety?.provider429Events ?? [];
      // v4.7.x wrote a link on every successful turn, which made ordinary
      // rotation answer 409. Link state from that epoch is discarded once.
      this.conversationLinks =
        (state.conversationLinksVersion ?? 1) >= CONVERSATION_LINK_STATE_VERSION
          ? pruneConversationLinks(state.conversationLinks ?? {}, Date.now())
          : {};
      this.rollDailySafetyIfNeeded(Date.now());

      const emailCounts = new Map<string, number>();
      for (const account of this.accounts) {
        const email = account.config.email;
        emailCounts.set(email, (emailCounts.get(email) ?? 0) + 1);
      }
      for (const account of this.accounts) {
        const saved = state.accounts[account.config.email];
        if (saved) {
          account.totalRequests = saved.totalRequests;
          account.dailyRequestCount = saved.dailyRequestCount ?? 0;
          account.dailyRequestDay = saved.dailyRequestDay ?? currentUtcDay();
          account.cooldownsByModel = saved.cooldownsByModel ?? {};
          if (
            saved.cooldownUntil !== undefined &&
            Object.keys(account.cooldownsByModel).length === 0
          ) {
            // legacy migration: apply global cooldown to default
            account.cooldownsByModel["__default__"] = saved.cooldownUntil;
          }
          account.quotaExhaustedAt = saved.quotaExhaustedAt;
          account.disabled = saved.disabled;
          account.flagged = saved.flagged ?? false;
          if (saved.quarantinedProviders) {
            for (const [providerId, entry] of Object.entries(saved.quarantinedProviders)) {
              if (entry && typeof entry.reason === "string" && entry.reason &&
                typeof entry.quarantinedAt === "number" && Number.isFinite(entry.quarantinedAt)) {
                (account.quarantinedProviders ??= {})[providerId] = entry;
              }
            }
          }
          const legacyToSQuarantine = account.flagged &&
            Boolean(saved.antigravitySanction || saved.flagReason?.startsWith(ANTIGRAVITY_QUARANTINE_PREFIX));
          if (legacyToSQuarantine) {
            // Legacy whole-account ToS quarantine: narrow it to the Antigravity
            // providers so sibling credentials (Codex, Ollama, …) serve again.
            const at = typeof saved.flaggedAt === "number" && Number.isFinite(saved.flaggedAt) && saved.flaggedAt > 0
              ? saved.flaggedAt
              : Date.now();
            const entry: ProviderQuarantine = {
              reason: saved.antigravitySanction
                ? antigravityQuarantineReason(saved.antigravitySanction.operation)
                : saved.flagReason ?? antigravityQuarantineReason("generation"),
              quarantinedAt: at,
              ...(saved.antigravitySanction ? { sanction: saved.antigravitySanction } : {}),
            };
            const targets = ANTIGRAVITY_FAMILY_PROVIDERS.filter((pid) => hasCredential(account.config, pid));
            for (const pid of targets.length > 0 ? targets : [DEFAULT_PROVIDER]) {
              (account.quarantinedProviders ??= {})[pid] ??= entry;
            }
            account.flagged = false;
            delete account.flaggedAt;
            account.lastError = null;
            migratedProviderQuarantines = true;
          } else if (account.flagged) {
            account.lastError = saved.flagReason ?? null;
            if (typeof saved.flaggedAt === "number" && Number.isFinite(saved.flaggedAt) && saved.flaggedAt > 0) {
              account.flaggedAt = saved.flaggedAt;
            }
          } else {
            delete account.flaggedAt;
          }
          this.expandAntigravityQuarantineToFamily(account);
          for (const providerId of Object.keys(account.quarantinedProviders ?? {})) {
            this.applyProviderQuarantineBlock(account, providerId, false);
          }
          account.allowFreshWindowStartsOverride =
            saved.allowFreshWindowStartsOverride ?? false;
          if (Array.isArray(saved.quota) && saved.quota.length > 0) {
            account.quota = saved.quota
              .filter(
                (q) =>
                  q &&
                  typeof q.modelKey === "string" &&
                  (!q.providerId || hasCredential(account.config, q.providerId)),
              )
              .map((q) => ({
                ...q,
                ...(q.windows ? { windows: q.windows.map((w) => ({ ...w })) } : {}),
              }));
          }
          if (
            typeof saved.lastQuotaPoll === "number" &&
            Number.isFinite(saved.lastQuotaPoll) &&
            saved.lastQuotaPoll > 0
          ) {
            account.lastQuotaPoll = saved.lastQuotaPoll;
          }
        }
        // A legacy email switch cannot identify one of several project/workspace
        // accounts. New state is authoritative so changed identities do not
        // inherit switches from an older credential with the same email.
        const disabledProviders = state.disabledProvidersByAccount
          ? state.disabledProvidersByAccount[getAccountIdentity(account)]
          : emailCounts.get(account.config.email) === 1 ? saved?.disabledProviders : undefined;
        if (disabledProviders?.length) account.disabledProviders = [...disabledProviders];
      }
      this.migratePersistedQuotaStateKeys();
      // Cap explicit generic/non-Google cooldowns to 30 min. An unresolved key
      // may be a dynamic Google model, so preserve it until catalog hydration.
      const maxCooldown = 30 * 60 * 1000;
      const now = Date.now();
      let prunedExpiredCooldowns = false;
      for (const account of this.accounts) {
        if (this.pruneExpiredCooldowns(account, now)) {
          prunedExpiredCooldowns = true;
        }
        for (const [model, cooldown] of Object.entries(
          account.cooldownsByModel,
        )) {
          if (
            (model === "__default__" ||
              getProviderIdForPoolKey(model) !== DEFAULT_PROVIDER) &&
            cooldown > now + maxCooldown
          ) {
            account.cooldownsByModel[model] = now + maxCooldown;
          }
        }
        this.reconcileExpiredQuotaWindows(account, now);
      }
      this.log("Loaded persisted state");
      if (prunedDeprecatedModels) {
        this.log("Pruned persisted state for deprecated Antigravity models");
      }
      if (prunedDeprecatedModels || prunedExpiredCooldowns || migratedProviderQuarantines) {
        this.scheduleStateSave();
      }
    } catch {
      this.log("Could not load state, starting fresh");
    }
    this.loadTokenUsage();
  }

  private migratePersistedQuotaStateKeys(): void {
    const foldDeadlines = (
      deadlines: Record<string, number>,
      resolveKey: (key: string) => string = (key) => this.resolveQuotaStateKey(key),
    ) => {
      const folded: Record<string, number> = {};
      for (const [key, deadline] of Object.entries(deadlines)) {
        const canonical = resolveKey(key);
        folded[canonical] = Math.max(folded[canonical] ?? 0, deadline);
      }
      return folded;
    };

    this.modelBreakers = foldDeadlines(this.modelBreakers);
    const projectBreakers: Record<string, number> = {};
    for (const [key, deadline] of Object.entries(this.projectModelBreakers)) {
      const separator = key.lastIndexOf("::");
      const canonical = separator < 0
        ? key
        : projectModelKey(
            key.slice(0, separator),
            this.resolveQuotaStateKey(key.slice(separator + 2)),
          );
      projectBreakers[canonical] = Math.max(
        projectBreakers[canonical] ?? 0,
        deadline,
      );
    }
    this.projectModelBreakers = projectBreakers;
    this.provider429Events = this.provider429Events.map((event) => ({
      ...event,
      modelKey: this.resolveQuotaStateKey(event.modelKey),
    }));
    for (const account of this.accounts) {
      account.cooldownsByModel = foldDeadlines(account.cooldownsByModel, (key) =>
        this.resolveAccountQuotaStateKey(account, key),
      );
    }
  }

  private loadTokenUsage(): void {
    try {
      const parsed = getCachedTokenUsage() as any;

      if (!parsed) return;

      const normalize = (arr: any[]): TokenBucket[] =>
        (arr || [])
          .map((b: any) => ({
            period: b.period ?? b.hour ?? "unknown",
            inputTokens: Number(b.inputTokens || 0),
            outputTokens: Number(b.outputTokens || 0),
            requests: Number(b.requests || 0),
            byModel: b.byModel || {},
          }))
          .filter((b: TokenBucket) => b.period && b.period !== "unknown");
      if (Array.isArray(parsed)) {
        // Migrate from flat array (old format)
        this.tokenBuckets = {
          minutes: normalize(parsed),
          hours: [],
          days: [],
          months: [],
        };
      } else {
        this.tokenBuckets = {
          minutes: normalize(parsed.minutes || []),
          hours: normalize(parsed.hours || []),
          days: normalize(parsed.days || []),
          months: normalize(parsed.months || []),
        };
      }
      const total =
        this.tokenBuckets.minutes.length +
        this.tokenBuckets.hours.length +
        this.tokenBuckets.days.length +
        this.tokenBuckets.months.length;
      this.log(`Loaded ${total} token usage buckets`);
    } catch {
      this.log("Could not load token usage, starting fresh");
    }
  }

  async saveState(): Promise<void> {
    const modelAccounts: Record<string, number> = {};
    const modelRequestCounts: Record<string, number> = {};
    const modelStickyAccounts: Record<string, number> = {};
    for (const [model, state] of this.modelState.entries()) {
      modelAccounts[model] = state.activeAccountIndex;
      modelRequestCounts[model] = state.requestsOnActiveAccount;
      if (state.stickyAccountIndex !== undefined) {
        modelStickyAccounts[model] = state.stickyAccountIndex;
      }
    }

    const disabledProvidersByAccount: Record<string, string[]> = {};
    const state: PersistedState = {
      dynamicModelSnapshots: dynamicCatalog.getPersistedSnapshots(
        this.accounts.filter((account) => !account.disabled && !account.flagged &&
          !account.invalidProviders?.[DEFAULT_PROVIDER] && hasCredential(account.config, DEFAULT_PROVIDER)).map((account) => ({
          id: getAccountIdentity(account),
          credentialGenerationFingerprint: getCredentialGenerationFingerprint(account, DEFAULT_PROVIDER),
        })),
      ),
      dynamicModelQuotaPools: dynamicCatalog.getDiscoveredQuotaPools(),
      dynamicModelOwnership: dynamicCatalog.getPersistedModelOwnership(
        this.accounts
          .filter(
            (account) =>
              !account.disabled &&
              !account.flagged &&
              !account.invalidProviders?.[DEFAULT_PROVIDER] &&
              hasCredential(account.config, DEFAULT_PROVIDER),
          )
          .map((account) => ({
            id: getAccountIdentity(account),
            credentialGenerationFingerprint:
              getCredentialGenerationFingerprint(account, DEFAULT_PROVIDER),
          })),
      ),
      ...(this.agyModels.size > 0
        ? {
            agyModelCatalog: [...this.agyModels].map((id) => {
              const entry = agyModelCatalog.getModel(id);
              return (
                entry ?? {
                  id,
                  modelEnum: id,
                  displayName: id,
                  quotaPool: resolveAgyQuotaPool(id),
                  contextWindow: null,
                }
              );
            }),
          }
        : {}),
      ...(() => {
        const agyOwnership = agyModelCatalog.getPersistedAccountOwnership(
          this.accounts
            .filter(
              (account) =>
                !account.disabled &&
                !account.flagged &&
                !account.invalidProviders?.[ANTIGRAVITY_AGY_PROVIDER_ID] &&
                hasCredential(account.config, ANTIGRAVITY_AGY_PROVIDER_ID),
            )
            .map((account) => getAccountIdentity(account)),
        );
        return Object.keys(agyOwnership).length > 0 ? { agyModelOwnership: agyOwnership } : {};
      })(),
      modelAccounts,
      modelRequestCounts,
      modelStickyAccounts,
      currentIndex: this.defaultIndex,
      protectivePauseUntil: this.protectivePauseUntil,
      protectivePauseReason: this.protectivePauseReason,
      allowFreshWindowStarts: this.allowFreshWindowStarts,
      autoWarmupEnabled: this.autoWarmupEnabled,
      safety: {
        day: this.safetyDay,
        projectRequests: { ...this.projectRequests },
        projectModelBreakers: { ...this.projectModelBreakers },
        modelBreakers: { ...this.modelBreakers },
        provider429Events: [...this.provider429Events],
      },
      conversationLinksVersion: CONVERSATION_LINK_STATE_VERSION,
      conversationLinks: pruneConversationLinks(this.conversationLinks, Date.now()),
      disabledProvidersByAccount,
      accounts: {},
    };
    const now = Date.now();
    for (const account of this.accounts) {
      this.pruneExpiredCooldowns(account, now);
      disabledProvidersByAccount[getAccountIdentity(account)] = [...(account.disabledProviders ?? [])];
      state.accounts[account.config.email] = {
        totalRequests: account.totalRequests,
        dailyRequestCount: account.dailyRequestCount,
        dailyRequestDay: account.dailyRequestDay,
        cooldownsByModel: { ...account.cooldownsByModel },
        quotaExhaustedAt: account.quotaExhaustedAt,
        disabled: account.disabled,
        flagged: account.flagged,
        ...(account.flagged && account.flaggedAt ? { flaggedAt: account.flaggedAt } : {}),
        flagReason: account.flagged ? account.lastError : null,
        ...(account.quarantinedProviders && Object.keys(account.quarantinedProviders).length > 0
          ? { quarantinedProviders: account.quarantinedProviders }
          : {}),
        allowFreshWindowStartsOverride: account.allowFreshWindowStartsOverride,
        ...(account.quota.length > 0
          ? {
              quota: account.quota.map((q) => ({
                ...q,
                ...(q.windows ? { windows: q.windows.map((w) => ({ ...w })) } : {}),
              })),
            }
          : {}),
        ...(account.lastQuotaPoll > 0 ? { lastQuotaPoll: account.lastQuotaPoll } : {}),
      };
    }
    try {
      await setCachedState(state);
    } catch (err) {
      this.log(`Failed to save state: ${err}`, "error");
    }
  }

  /**
   * Schedule a debounced state save. Multiple calls within STATE_SAVE_DEBOUNCE_MS
   * are coalesced into a single saveState() invocation. Hot paths (recordRequest,
   * markError, etc.) should use this instead of saveState() to avoid blocking
   * the event loop on every request.
   *
   * If a write is already in-flight when the timer fires, the next write is
   * scheduled for after it completes.
   */
  scheduleStateSave(): void {
    if (this.stateSaveTimer) return;
    this.stateSaveTimer = setTimeout(() => {
      this.stateSaveTimer = null;
      void this.runScheduledStateSave();
    }, AccountRotator.STATE_SAVE_DEBOUNCE_MS);
    if (this.stateSaveTimer.unref) this.stateSaveTimer.unref();
  }

  private async runScheduledStateSave(): Promise<void> {
    if (this.stateSaveInflight) {
      // A write is already running. Re-schedule ourselves to run after it.
      this.stateSavePending = true;
      await this.stateSaveInflight;
      return;
    }
    const write = this.saveState();
    this.stateSaveInflight = write;
    try {
      await write;
    } finally {
      this.stateSaveInflight = null;
      if (this.stateSavePending) {
        this.stateSavePending = false;
        this.scheduleStateSave();
      }
    }
  }

  /**
   * Force-flush any pending state writes. Called by SIGTERM/SIGINT handlers
   * in index.ts to minimise data loss on shutdown.
   */
  async flushPendingStateSave(): Promise<void> {
    if (this.stateSaveTimer) {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = null;
    }
    if (this.stateSaveInflight) await this.stateSaveInflight;
    this.stateSavePending = false;
    await this.saveState();
  }

  // =========================================================================
  // Quota Polling
  // =========================================================================

  private getBaseQuotaPollIntervalMs(): number {
    const configuredIntervalMs = this.config.quotaPollIntervalMs;
    return Number.isFinite(configuredIntervalMs) &&
      configuredIntervalMs >= MIN_QUOTA_POLL_INTERVAL_MS &&
      configuredIntervalMs <= MAX_QUOTA_POLL_INTERVAL_MS
      ? Math.floor(configuredIntervalMs)
      : DEFAULT_QUOTA_POLL_INTERVAL_MS;
  }

  private computeNextQuotaPollDelayMs(
    baseIntervalMs = this.getBaseQuotaPollIntervalMs(),
    now = Date.now(),
    random = Math.random,
  ): number {
    const available = this.accounts.filter((a) => !a.disabled && !a.flagged);
    const hasInFlight = available.some((a) => a.inFlightRequests > 0);
    const missingInitialQuota = available.some((a) => a.quota.length === 0);
    const recentActivityWindowMs = 15 * 60_000;
    const lastUsedAt = available.reduce(
      (latest, account) => Math.max(latest, account.lastUsed ?? 0),
      0,
    );
    const isRecentlyActive =
      lastUsedAt > 0 && now - lastUsedAt < recentActivityWindowMs;

    let effectiveBaseMs = baseIntervalMs;
    if (!hasInFlight && !isRecentlyActive && !this.autoWarmupEnabled && !missingInitialQuota) {
      const idleMs = lastUsedAt > 0 ? now - lastUsedAt : now - this.startTime;
      const idleMultiplier = idleMs >= 60 * 60_000 ? 4 : 2;
      const idleCapMs = Math.max(baseIntervalMs, 30 * 60_000);
      effectiveBaseMs = Math.min(idleCapMs, baseIntervalMs * idleMultiplier);

      let nextCooldownExpiry = Infinity;
      for (const account of available) {
        for (const until of Object.values(account.cooldownsByModel)) {
          if (until > now && until < nextCooldownExpiry) {
            nextCooldownExpiry = until;
          }
        }
      }
      if (Number.isFinite(nextCooldownExpiry)) {
        effectiveBaseMs = Math.min(
          effectiveBaseMs,
          Math.max(baseIntervalMs, nextCooldownExpiry - now),
        );
      }
    }

    const jitterFactor = 0.85 + random() * 0.35;
    return Math.min(
      MAX_QUOTA_POLL_INTERVAL_MS,
      Math.max(MIN_QUOTA_POLL_INTERVAL_MS, Math.round(effectiveBaseMs * jitterFactor)),
    );
  }

  private scheduleNextQuotaPoll(): void {
    if (this.quotaPollingStopped) return;
    if (this.quotaPollTimer) {
      clearTimeout(this.quotaPollTimer);
      this.quotaPollTimer = null;
    }
    const delayMs = this.computeNextQuotaPollDelayMs();
    this.quotaPollTimer = setTimeout(() => {
      this.quotaPollTimer = null;
      void this.runScheduledQuotaPoll(false);
    }, delayMs);
    this.quotaPollTimer.unref?.();
  }

  private async runScheduledQuotaPoll(isInitial: boolean): Promise<void> {
    if (isInitial) {
      this.quotaInitialPollTimer = null;
    }
    if (this.quotaPollingStopped) return;
    try {
      await this.pollAllQuotas(true);
    } finally {
      if (!this.quotaPollingStopped) {
        this.scheduleNextQuotaPoll();
      }
    }
  }

  private startQuotaPolling(): void {
    this.quotaPollingStopped = false;
    const intervalMs = this.getBaseQuotaPollIntervalMs();
    this.log(`Quota polling every ${Math.round(intervalMs / 1000)}s (jittered)`);

    // Initial poll (delayed 2-5s to allow token refresh first and avoid fixed cadence)
    const initialDelayMs = 2000 + Math.floor(Math.random() * 3000);
    this.quotaInitialPollTimer = setTimeout(() => {
      void this.runScheduledQuotaPoll(true);
    }, initialDelayMs);
    this.quotaInitialPollTimer.unref?.();

    this.scheduleNextQuotaPoll();
  }

  stopQuotaPolling(): void {
    this.quotaPollingStopped = true;
    if (this.quotaInitialPollTimer) {
      clearTimeout(this.quotaInitialPollTimer);
      this.quotaInitialPollTimer = null;
    }
    if (this.quotaPollTimer) {
      clearTimeout(this.quotaPollTimer);
      this.quotaPollTimer = null;
    }
  }

  /**
   * Emit one consolidated RAW POLL line per quota cycle, with Antigravity
   * pools first and Ollama (usage) pools last. Per-provider strings are
   * collected into `account.lastPollByProvider` by each adapter.
   */
  private logConsolidatedPoll(account: AccountRuntime): void {
    const stash = account.lastPollByProvider;
    if (!stash) return;
    const ordered = PROVIDER_ORDER
      .filter((pid) => stash[pid])
      .map((pid) => `${pid}: ${stash[pid]}`);
    if (ordered.length > 0) {
      this.log(`RAW POLL ${account.config.email} -> ${ordered.join(" | ")}`);
    }
    account.lastPollByProvider = {};
  }

  pollAccountQuota(
    account: AccountRuntime,
    options?: {
      skipAgy?: boolean;
      forceCooldownSync?: boolean;
      agyRefreshMode?: "full" | "quota-only";
      forceRefresh?: boolean;
    },
  ): Promise<boolean> {
    const allowAgy = options?.skipAgy !== true;
    const forceCooldownSync = options?.forceCooldownSync === true;
    const agyRefreshMode: "full" | "quota-only" = options?.agyRefreshMode ?? "full";
    const forceRefresh = options?.forceRefresh === true;
    if (allowAgy) {
      this.quotaRepollIncludeAgy.add(account);
      if (agyRefreshMode === "full") {
        this.quotaRepollFullAgy.add(account);
      }
    }
    if (forceCooldownSync) {
      this.quotaRepollForceCooldownSync.add(account);
    }
    if (forceRefresh) {
      this.quotaRepollForceRefresh.add(account);
    }
    const inFlight = this.quotaPolls.get(account);
    if (inFlight) {
      this.quotaRepollRequested.add(account);
      return inFlight;
    }

    const run = (async (): Promise<boolean> => {
      let quotaPublished = false;
      let nextAllowAgy = allowAgy;
      let nextForceSync = forceCooldownSync;
      let nextAgyMode: "full" | "quota-only" = agyRefreshMode;
      let nextForceRefresh = forceRefresh;
      do {
        this.quotaRepollRequested.delete(account);
        if (this.quotaRepollIncludeAgy.delete(account)) {
          nextAllowAgy = true;
        }
        if (this.quotaRepollForceCooldownSync.delete(account)) {
          nextForceSync = true;
        }
        if (this.quotaRepollFullAgy.delete(account)) {
          nextAgyMode = "full";
        }
        if (this.quotaRepollForceRefresh.delete(account)) {
          nextForceRefresh = true;
        }
        quotaPublished =
          (await this.pollAccountQuotaOnce(
            account,
            nextAllowAgy,
            nextForceSync,
            nextAgyMode,
            nextForceRefresh,
          )) || quotaPublished;
        nextAllowAgy = false;
        nextForceSync = false;
        nextAgyMode = "quota-only";
        nextForceRefresh = false;
      } while (this.quotaRepollRequested.has(account));
      return quotaPublished;
    })();

    const tracked = run.finally(() => {
      this.quotaPolls.delete(account);
      this.quotaRepollIncludeAgy.delete(account);
      this.quotaRepollForceCooldownSync.delete(account);
      this.quotaRepollFullAgy.delete(account);
      this.quotaRepollForceRefresh.delete(account);
    });
    this.quotaPolls.set(account, tracked);
    return tracked;
  }

  private async pollAccountQuotaOnce(
    account: AccountRuntime,
    allowAgy = true,
    forceCooldownSync = false,
    agyRefreshMode: "full" | "quota-only" = "full",
    forceRefresh = false,
  ): Promise<boolean> {
    if (account.disabled || account.flagged) return false;
    let quotaPublished = false;
    const snapshotRevision = dynamicCatalog.snapshotRevision;
    const cooldownSnapshotAtStart: Record<string, number> = { ...account.cooldownsByModel };
    const cooldownsBefore = JSON.stringify(account.cooldownsByModel);
    try {
      const quotaCtx: QuotaFetchContext = {
        log: (message) => this.log(message),
        markFlagged: (acc, reason, options) =>
          this.markFlagged(acc, reason, options),
        reportQuotaPollFlag: (acc, statusCode, errorText) =>
          this.reportQuotaPollFlag(acc, statusCode, errorText),
        quarantineAccountAfterForbidden: (acc, sanction, providerId) =>
          this.quarantineAccountAfterForbidden(acc, sanction, providerId),
        markProviderInvalid: (acc, providerId, reason) =>
          this.markProviderInvalid(acc, providerId, reason),
        setProviderCooldown: (acc, providerId, durationMs) =>
          this.setProviderCooldown(acc, providerId, durationMs),
      };
      // Parent-account model: poll quota for every active, valid provider credential
      // the account holds (Google OAuth pools + Ollama usage pools).
      const providerIds = new Set<string>(
        (account.config.credentials ?? []).map((c) => c.provider),
      );
      if (providerIds.size === 0) providerIds.add(primaryProviderId(account.config));
      for (const pid of providerIds) {
        if (!allowAgy && pid === ANTIGRAVITY_AGY_PROVIDER_ID) continue;
        if (account.disabled || account.flagged) break;
        if (account.invalidProviders?.[pid]) continue;
        if (this.isProviderOffForAccount(account, pid)) continue;
        const providerQuotaCtx: QuotaFetchContext = {
          ...quotaCtx,
          quarantineAccountAfterForbidden: (acc, sanction) =>
            this.quarantineAccountAfterForbidden(acc, sanction, pid),
          reportQuotaPollFlag: (acc, statusCode, errorText) =>
            this.reportQuotaPollFlag(acc, statusCode, errorText, "quota-poll", pid),
          refreshMode: pid === ANTIGRAVITY_AGY_PROVIDER_ID ? agyRefreshMode : undefined,
          forceRefresh: pid === ANTIGRAVITY_AGY_PROVIDER_ID ? forceRefresh : undefined,
        };
        try {
          await this.ensureValidTokenForProvider(account, pid);
          if (account.disabled || account.flagged) break;
          const prevLastQuotaPoll = account.lastQuotaPoll;
          const prevQuotaJson = JSON.stringify(account.quota);
          const prevTier = account.config.tier;
          const hadAgyOwnership =
            pid === ANTIGRAVITY_AGY_PROVIDER_ID &&
            agyModelCatalog.hasAccountOwnership(getAccountIdentity(account));
          await getProviderAdapter(pid).fetchQuota(account, providerQuotaCtx);
          if (account.flagged) break;
          if (pid === DEFAULT_PROVIDER) {
            this.migratePersistedQuotaStateKeys();
          }
          if (pid === ANTIGRAVITY_AGY_PROVIDER_ID) {
            const ids = agyModelCatalog.getModelIds();
            if (ids.length > 0) {
              const changed =
                ids.length !== this.agyModels.size ||
                ids.some((id) => !this.agyModels.has(id));
              this.setAgyModels(ids);
              if (changed) this.scheduleStateSave();
            }
            if (
              !hadAgyOwnership &&
              agyModelCatalog.hasAccountOwnership(getAccountIdentity(account))
            ) {
              this.scheduleStateSave();
            }
          }
          if (account.config.tier !== prevTier) {
            const cfgAcc = this.config.accounts.find((a) => a.email === account.config.email);
            if (cfgAcc) {
              cfgAcc.tier = account.config.tier;
              cfgAcc.type = account.config.type;
            }
            void saveAccountsConfig(this.config).catch(() => undefined);
          }
          const providerUpdatedQuota =
            account.lastQuotaPoll !== prevLastQuotaPoll ||
            JSON.stringify(account.quota) !== prevQuotaJson ||
            account.config.tier !== prevTier;
          if (providerUpdatedQuota) {
            quotaPublished = true;
          }
        } catch (err) {
          // One invalid provider credential must not suppress sibling pools.
          if (pid === ANTIGRAVITY_AGY_PROVIDER_ID) {
            this.log(
              `${account.config.email}: ${pid} quota poll failed: ${err instanceof Error ? err.message : String(err)}`,
              "warn",
            );
          }
        }
      }
    } catch {
      // Token refresh or quota fetch failed, skip this account
    }

    let cooldownChanged = false;
    if (
      account.lastPollByProvider?.[DEFAULT_PROVIDER] !== undefined ||
      account.lastPollByProvider?.[ANTIGRAVITY_AGY_PROVIDER_ID] !== undefined ||
      forceCooldownSync
    ) {
      const now = Date.now();
      for (const quota of account.quota) {
        const supportsQuotaSync =
          quota.providerId === DEFAULT_PROVIDER ||
          quota.providerId === ANTIGRAVITY_AGY_PROVIDER_ID ||
          quota.providerId === "ollama" ||
          quota.providerId === "openai-codex" ||
          quota.providerId === undefined;
        if (!supportsQuotaSync) continue;

        if (quota.percentRemaining > 0) {
          const existingCooldown = account.cooldownsByModel[quota.modelKey];
          if (
            existingCooldown !== undefined &&
            existingCooldown > now &&
            (forceCooldownSync || now - account.quotaExhaustedAt >= 60_000)
          ) {
            delete account.cooldownsByModel[quota.modelKey];
            cooldownChanged = true;
          }
          continue;
        }

        if (
          (quota.providerId !== DEFAULT_PROVIDER &&
            quota.providerId !== ANTIGRAVITY_AGY_PROVIDER_ID) ||
          !quota.resetTime
        ) {
          continue;
        }
        const resetAt = new Date(quota.resetTime).getTime();
        if (
          !Number.isFinite(resetAt) ||
          resetAt <= now ||
          account.cooldownsByModel[quota.modelKey] !== cooldownSnapshotAtStart[quota.modelKey] ||
          account.cooldownsByModel[quota.modelKey] === resetAt
        ) {
          continue;
        }
        account.cooldownsByModel[quota.modelKey] = resetAt;
        cooldownChanged = true;
      }
    }
    if (!cooldownChanged && JSON.stringify(account.cooldownsByModel) !== cooldownsBefore) {
      cooldownChanged = true;
    }
    if (
      quotaPublished ||
      cooldownChanged ||
      snapshotRevision !== dynamicCatalog.snapshotRevision
    ) {
      this.scheduleStateSave();
    }
    if (cooldownChanged) this.requestWaiterDrain();

    // Consolidated RAW POLL across all providers on this account:
    // google first (Antigravity OAuth pools), then ollama (usage pools).
    this.logConsolidatedPoll(account);
    return quotaPublished;
  }

  private pollAllQuotas(scheduled = false): Promise<void> {
    if (this.quotaPollCycle) return this.quotaPollCycle;
    this.quotaPollCycle = this.pollAllQuotasOnce(scheduled).finally(() => {
      this.quotaPollCycle = null;
    });
    return this.quotaPollCycle;
  }

  private async pollAllQuotasOnce(scheduled = false): Promise<void> {
    void this.refreshOllamaCatalogOnce().catch(() => {});
    void this.refreshCodexCatalogOnce().catch(() => {});
    void this.refreshOpenCodeZenCatalogOnce().catch(() => {});

    const available = this.accounts.filter((a) => !a.disabled && !a.flagged);
    const agyTargets = this.getActiveAgyPollTargets(Date.now());
    this.reconcileDynamicCatalog();
    let quotaPublished = false;
    let polledCount = 0;
    for (let i = 0; i < available.length; i++) {
      if (scheduled && this.quotaPollingStopped) break;
      const account = available[i];
      const skipAgy =
        agyTargets !== null &&
        hasCredential(account.config, ANTIGRAVITY_AGY_PROVIDER_ID) &&
        !agyTargets.has(account);
      if (
        skipAgy &&
        !this.hasEligibleProviderOtherThan(account, ANTIGRAVITY_AGY_PROVIDER_ID)
      ) {
        continue;
      }
      if (scheduled && polledCount > 0) {
        const spacingMs = 250 + Math.floor(Math.random() * 1000);
        await new Promise((resolve) => setTimeout(resolve, spacingMs));
        if (this.quotaPollingStopped) break;
      }
      polledCount++;
      if (await this.pollAccountQuota(account, { skipAgy })) {
        quotaPublished = true;
      }

      // Auto-warmup reuses the bulk path so all successful kickstarts are
      // followed by one account-level quota refresh, not one refresh per pool.
      if (this.autoWarmupEnabled && account.allowFreshWindowStartsOverride) {
        try {
          const warmup = await this.kickstartAllFreshTimers(account.config.email);
          if (warmup.results.some((result) => result.ok)) {
            quotaPublished = true;
          }
        } catch {
          // Warmup is opportunistic and must not abort the polling cycle.
        }
      }
    }

    if (quotaPublished) this.requestWaiterDrain();

    if (this.isProtectivePauseActive(Date.now())) {
      return;
    }

    // Check per-model quota-based rotation (disabled for quota-aware policies
    // like sticky-quota and sequential-quota that drain an account to 0%).
    if (this.config.rotateOnQuotaDrop > 0 && !this.isQuotaAwarePolicy()) {
      for (const [modelKey, mState] of this.modelState.entries()) {
        const account = this.accounts[mState.activeAccountIndex];
        if (!account) continue;

        const modelQuota = this.getModelQuota(account, modelKey);
        if (modelQuota < 0) continue; // No data yet

        if (mState.quotaAtRotationStart < 0) {
          // First reading for this rotation
          mState.quotaAtRotationStart = modelQuota;
          this.log(
            `${account.config.label || account.config.email} [${modelKey}]: baseline quota ${modelQuota}%`,
          );
        } else {
          const drop = mState.quotaAtRotationStart - modelQuota;
          if (drop >= this.config.rotateOnQuotaDrop) {
            // Only rotate if there's a healthy account to rotate to
            const hasHealthy = this.accounts.some(
              (a, idx) =>
                idx !== mState.activeAccountIndex &&
                this.isRoutableForModel(a, modelKey, Date.now()),
            );
            if (hasHealthy) {
              this.log(
                `${account.config.label || account.config.email} [${modelKey}]: quota dropped ${drop}% (${mState.quotaAtRotationStart}% -> ${modelQuota}%), rotating`,
              );
              await this.rotateModel(modelKey);
            } else {
              this.log(
                `${account.config.label || account.config.email} [${modelKey}]: quota dropped ${drop}% but no healthy accounts available, staying`,
              );
              mState.quotaAtRotationStart = modelQuota; // Reset baseline
            }
          }
        }
      }
    }
  }

  private reportQuotaPollFlag(
    account: AccountRuntime,
    statusCode: number,
    errorText: string,
    model = "quota-poll",
    providerId?: string,
  ): void {
    // Only emit flag telemetry on the transition into an invalid state; never
    // re-emit on repeated polls/kickstarts for an already-invalidated provider.
    if (providerId && account.invalidProviders?.[providerId]) return;
    const modelKey = model === "quota-poll" ? account.quota[0]?.modelKey ?? model : model;
    const ctx = this.getFlagContext(account, modelKey);
    const lower = errorText.toLowerCase();
    const matchedPatterns = FLAG_PATTERNS.filter((p) => lower.includes(p));
    reportFlagEvent({
      flagHttpStatus: statusCode,
      ...extractFlagReason(errorText),
      flagPatternsMatched: matchedPatterns.length > 0 ? matchedPatterns : [],
      model,
      timerType: ctx.timerType as FlagEventData["timerType"],
      accountQuotaPercent: ctx.accountQuotaPercent,
      wasProAccount: ctx.wasProAccount,
      accountTotalRequests: account.totalRequests,
      accountRequestsLastHour: ctx.accountRequestsLastHour,
      accountConcurrentAtFlag: account.inFlightRequests,
      poolSize: ctx.poolSize,
      poolHealthyCount: ctx.poolHealthyCount,
      protectivePauseTriggered: false,
      uptimeSeconds: ctx.uptimeSeconds,
      timeSinceLastFlagSeconds: -1,
    });
  }

  private resolveQuotaLookupKey(
    account: AccountRuntime,
    modelKey: string,
  ): string {
    if (isImageGenerationModel(modelKey)) return IMAGE_QUOTA_POOL_KEY;
    const accountId = getAccountIdentity(account);
    const dynamicForAccount = dynamicCatalog.resolveQuotaPoolForAccount(
      accountId,
      modelKey,
    );
    if (
      dynamicForAccount &&
      (account.quota.length === 0 ||
        account.quota.some((q) => q.modelKey === dynamicForAccount) ||
        getProviderIdForPoolKey(dynamicForAccount) !== DEFAULT_PROVIDER)
    ) {
      return this.resolvePoolKey(account, dynamicForAccount);
    }
    if (
      account.quota.some((q) => q.modelKey === modelKey) ||
      this.isKnownDynamicPoolKey(modelKey, account)
    ) {
      return this.resolvePoolKey(account, modelKey);
    }
    const resolved =
      dynamicForAccount ??
      resolveQuotaModelKey(modelKey) ??
      modelKey;
    return this.resolvePoolKey(account, resolved);
  }

  private findAccountQuotaRow(
    account: AccountRuntime,
    quotaKey: string,
  ): ModelQuota | undefined {
    return (
      account.quota.find((q) => q.modelKey === quotaKey) ??
      (quotaKey.startsWith(`${CODEX_QUOTA_MODEL_KEY}:`)
        ? account.quota.find((candidate) => candidate.modelKey === CODEX_QUOTA_MODEL_KEY)
        : quotaKey.startsWith(`${OPENCODE_ZEN_PROVIDER_ID}:`)
          ? account.quota.find((candidate) => candidate.providerId === OPENCODE_ZEN_PROVIDER_ID)
          : undefined)
    );
  }

  // Get quota % for a specific model on an account. Returns -1 if no data.
  private getModelQuota(account: AccountRuntime, modelKey: string): number {
    this.reconcileExpiredQuotaWindows(account, Date.now());
    const quotaKey = this.resolveQuotaLookupKey(account, modelKey);
    const q = this.findAccountQuotaRow(account, quotaKey);
    if (!q && quotaKey === "monthly") {
      // Legacy subscriptions still report explicit session/weekly windows on
      // /api/balance; both windows constrain the same Ollama account.
      const windows = account.quota.filter((quota) => quota.modelKey === "session" || quota.modelKey === "weekly");
      if (windows.length > 0) return Math.min(...windows.map((quota) => quota.percentRemaining));
    }
    if (!q) {
      if (
        getProviderIdForPoolKey(quotaKey) === ANTIGRAVITY_AGY_PROVIDER_ID &&
        account.lastQuotaPoll > 0 &&
        account.quota.some((row) => row.providerId === ANTIGRAVITY_AGY_PROVIDER_ID)
      ) {
        return 0;
      }
      return -1;
    }
    // Legacy Ollama state used a session pool gated by a weekly pool. Keep
    // that compatibility rule only for old in-memory state; current Ollama
    // accounts expose one monthly pool and need no secondary gate.
    if (quotaKey === "session") {
      const weekly = account.quota.find((w) => w.modelKey === "weekly");
      if (weekly && weekly.percentRemaining === 0) return 0;
    }
    // Included monthly credits can be exhausted while prepaid credits still work.
    // Keep the actual included percentage in status; use a positive eligibility
    // floor for routing while the provider reports spendable purchased credit.
    if (q.modelKey === "monthly" && (q.credits?.purchasedUsd ?? 0) > 0) {
      return Math.max(1, q.percentRemaining);
    }
    return q.percentRemaining;
  }

  // Get timer type for a specific model on an account
  private getModelTimerType(
    account: AccountRuntime,
    modelKey: string,
  ): ModelQuota["timerType"] {
    const quotaKey = this.resolveQuotaLookupKey(account, modelKey);
    const q = this.findAccountQuotaRow(account, quotaKey);
    return q?.timerType ?? "fresh";
  }

  // A pool is "idle for kickstart" when it has a fresh pool (no active timer).
  // Sending a minimal kickstart request against an idle pool starts the consumption clock.
  private isQuotaIdleForKickstart(q: ModelQuota): boolean {
    return q.timerType === "fresh";
  }

  /**
   * Resolve kickstart by quota-pool owner, never by the account's primary
   * provider. Parent accounts may hold several credentials, and each provider
   * supplies its own kickstart implementation.
   */
  private getKickstartTarget(
    account: AccountRuntime,
    quotaModelKey: string,
  ): {
    poolKey: string;
    providerId: string;
    adapter: ReturnType<typeof getProviderAdapter>;
    upstreamModel: string;
    upstreamModels: string[];
  } | null {
    const poolKey = this.resolveAccountPoolKey(account, quotaModelKey);
    const quota = account.quota.find((candidate) => candidate.modelKey === poolKey);
    const providerId =
      quota?.providerId ??
      getProviderIdForPoolKey(poolKey);
    if (!hasCredential(account.config, providerId)) return null;

    const adapter = getProviderAdapter(providerId);
    const providerOff = isProviderTurnedOff(this.getConfig(), providerId);
    const rawCandidates = adapter.getKickstartModelsForPool
      ? adapter.getKickstartModelsForPool(poolKey, account)
      : (() => {
          const single = adapter.getKickstartModelForPool(poolKey);
          return single ? [single] : [];
        })();

    let upstreamModels = [...rawCandidates];
    if (providerId === DEFAULT_PROVIDER) {
      const isCustomPool = !QUOTA_MODEL_KEYS[poolKey];
      const allOff =
        upstreamModels.length > 0 &&
        !providerOff &&
        upstreamModels.every((model) =>
          isProviderModelOff(this, providerId, model),
        );
      if (upstreamModels.length === 0 || allOff || isCustomPool) {
        const accountCandidates = dynamicCatalog
          .getModelsForQuotaPool(poolKey, getAccountIdentity(account))
          .filter((entry) => !entry.id.toLowerCase().endsWith("-disabled"));
        if (accountCandidates.length > 0) {
          const activeCandidates = providerOff || (upstreamModels.length > 0 && !allOff)
            ? accountCandidates
            : accountCandidates.filter(
                (entry) => !isProviderModelOff(this, providerId, entry.id),
              );
          if (activeCandidates.length === 0) return null;
          const preferred = activeCandidates.find((entry) =>
            /(?:^|-)(?:low|lite|flash|medium)$/i.test(entry.id),
          );
          const dynamicIds = [
            ...(preferred ? [preferred.id] : []),
            ...activeCandidates
              .map((entry) => entry.id)
              .filter((id) => id !== preferred?.id),
          ];
          upstreamModels = (allOff || isCustomPool || upstreamModels.length === 0)
            ? dynamicIds
            : Array.from(new Set([...dynamicIds, ...upstreamModels]));
        }
      }
    }
    if (upstreamModels.length === 0) return null;

    return {
      poolKey,
      providerId,
      adapter,
      upstreamModel: upstreamModels[0],
      upstreamModels,
    };
  }

  // Timer priority for a specific model:
  //   1 (highest) = short rolling window (e.g. <= 6h such as 5h) -> expires soonest
  //   1.5         = medium window (e.g. daily / 12h)
  //   2           = weekly / 7d timer -> already ticking, keep those long windows moving
  //   3 (lowest)  = fresh / monthly -> no visible short/weekly timer is running yet
  private getModelTimerPriority(
    account: AccountRuntime,
    modelKey: string,
  ): number {
    const quotaKey = this.resolveQuotaLookupKey(account, modelKey);
    const q = this.findAccountQuotaRow(account, quotaKey);
    const type = q?.timerType ?? "fresh";
    if (type === "5h") return 1;
    if (type === "7d") return 2;
    if (type === "fresh" || type === "monthly") return 3;
    const activeWindow = q?.windows
      ?.filter((w) => w.active && w.durationMs !== undefined)
      .sort((a, b) => (a.durationMs ?? Infinity) - (b.durationMs ?? Infinity))[0];
    const durationMs = activeWindow?.durationMs;
    if (durationMs !== undefined) {
      if (durationMs <= 6 * 60 * 60 * 1000) return 1;
      if (durationMs <= 24 * 60 * 60 * 1000) return 1.5;
      if (durationMs <= 8 * 24 * 60 * 60 * 1000) return 2;
      return 2.5;
    }
    if (type === "daily" || type === "1d" || type === "24h") return 1.5;
    return 2;
  }

  private isFreshWindowAllowed(
    account: AccountRuntime,
    modelKey: string,
  ): boolean {
    if (this.allowFreshWindowStarts) return true;
    if (account.allowFreshWindowStartsOverride) return true;
    return this.getModelTimerType(account, modelKey) !== "fresh";
  }

  private isEffectiveFreshWindowAllowed(account: AccountRuntime): boolean {
    return (
      this.allowFreshWindowStarts || account.allowFreshWindowStartsOverride
    );
  }

  private isTimedWindow(account: AccountRuntime, modelKey: string): boolean {
    return this.getModelTimerType(account, modelKey) !== "fresh";
  }

  private hasTimedCandidate(
    modelKey: string,
    now: number,
    excludeIdx: number = -1,
  ): boolean {
    return this.accounts.some((account, idx) => {
      if (idx === excludeIdx) return false;
      if (!this.isAvailableForModel(account, modelKey, now)) return false;
      if (this.getModelQuota(account, modelKey) === 0) return false;
      return this.isTimedWindow(account, modelKey);
    });
  }

  private isQuotaAwarePolicy(
    policy: Config["routingPolicy"] = this.config.routingPolicy,
  ): boolean {
    return policy === "sequential-quota" || policy === "sticky-quota";
  }

  private isWeeklyResetPriorityPool(modelKey: string): boolean {
    const lower = modelKey.trim().toLowerCase();
    return (
      lower === AGY_QUOTA_POOL_CLAUDE ||
      lower === AGY_QUOTA_POOL_GEMINI ||
      lower === "claude" ||
      lower === "gemini" ||
      lower === IMAGE_QUOTA_POOL_KEY ||
      isImageGenerationModel(lower)
    );
  }

  private getWeeklyResetAtMs(
    account: AccountRuntime,
    modelKey: string,
    now: number,
  ): number {
    const quotaKey = this.resolveQuotaLookupKey(account, modelKey);
    const q = this.findAccountQuotaRow(account, quotaKey);
    if (!q) return Infinity;
    if (Array.isArray(q.windows) && q.windows.length > 0) {
      let earliestWeekly = Infinity;
      for (const w of q.windows) {
        const winKey = w.window?.trim().toLowerCase() ?? "";
        const isWeekly =
          winKey === "weekly" ||
          winKey === "7d" ||
          (w.durationMs !== undefined &&
            w.durationMs >= 6 * 24 * 3600_000 &&
            w.durationMs <= 8 * 24 * 3600_000);
        if (!isWeekly || !w.resetTime) continue;
        const resetMs = Date.parse(w.resetTime);
        if (Number.isFinite(resetMs) && resetMs > now && resetMs < earliestWeekly) {
          earliestWeekly = resetMs;
        }
      }
      return earliestWeekly;
    }
    if (q.resetTime) {
      const resetMs = Date.parse(q.resetTime);
      if (
        Number.isFinite(resetMs) &&
        resetMs > now &&
        (q.timerType === "7d" || resetMs - now > 6 * 3600_000)
      ) {
        return resetMs;
      }
    }
    return Infinity;
  }

  private isModelConfirmedActiveForAccount(
    account: AccountRuntime,
    modelKey: string,
    autoScope?: AutoAccountScope,
  ): boolean {
    const modelId = autoScope?.modelId;
    if (!modelId) return false;
    const providerId = autoScope?.providerId ?? getProviderIdForPoolKey(modelKey);
    if (providerId === ANTIGRAVITY_AGY_PROVIDER_ID) {
      return agyModelCatalog.accountHasModel(getAccountIdentity(account), modelId) === true;
    }
    if (providerId === DEFAULT_PROVIDER) {
      return dynamicCatalog.hasModelForAccount(getAccountIdentity(account), modelId);
    }
    return false;
  }

  private isBetterWeeklyResetCandidate(
    candidate: {
      account: AccountRuntime;
      modelConfirmed: boolean;
      weeklyResetAt: number;
      quota: number;
      tierRank: number;
    },
    current: {
      account: AccountRuntime;
      modelConfirmed: boolean;
      weeklyResetAt: number;
      quota: number;
      tierRank: number;
    } | null,
    policy: Config["routingPolicy"],
  ): boolean {
    if (!current) return true;
    if (candidate.modelConfirmed !== current.modelConfirmed) {
      return candidate.modelConfirmed;
    }
    const candTimed = Number.isFinite(candidate.weeklyResetAt);
    const currTimed = Number.isFinite(current.weeklyResetAt);
    if (candTimed !== currTimed) {
      return candTimed;
    }
    if (candTimed && currTimed && candidate.weeklyResetAt !== current.weeklyResetAt) {
      return candidate.weeklyResetAt < current.weeklyResetAt;
    }
    const candFree = candidate.tierRank === FREE_TIER_RANK;
    const currFree = current.tierRank === FREE_TIER_RANK;
    if (candFree !== currFree) {
      return candFree;
    }
    if (policy === "sticky-quota") {
      const partialNew = candidate.quota > 0 && candidate.quota < 100;
      const partialCur = current.quota > 0 && current.quota < 100;
      if (partialNew !== partialCur) return partialNew;
      if (partialNew && partialCur && candidate.quota !== current.quota) {
        return candidate.quota < current.quota;
      }
    }
    return false;
  }

  private async hydrateBetterUnprobedAgyCandidates(
    modelKey: string,
    now: number,
    excludeIdx: number,
    autoScope?: AutoAccountScope,
    fallbackTarget?: { fallbackKey: string; switchKey: string } | null,
  ): Promise<boolean> {
    if (this.quotaPollingStopped) return false;
    if (
      !autoScope ||
      autoScope.providerId !== ANTIGRAVITY_AGY_PROVIDER_ID ||
      !autoScope.modelId
    ) {
      return false;
    }
    const policy = this.config.routingPolicy || "timer-first";
    if (!this.isQuotaAwarePolicy(policy) || !this.isWeeklyResetPriorityPool(modelKey)) {
      return false;
    }
    if (policy === "sticky-quota" && !this.isSharedStickyPool(modelKey)) {
      const effectiveFallback =
        fallbackTarget !== undefined
          ? fallbackTarget
          : this.resolveFallbackTarget(modelKey, now, autoScope);
      const state = effectiveFallback
        ? this.toFallbackModelStateView(effectiveFallback.fallbackKey)
        : this.modelState.get(modelKey);
      const pinned =
        state ? this.accounts[state.activeAccountIndex] : undefined;
      if (this.isShortStickyCooldownAccount(pinned, modelKey, now, autoScope)) {
        return false;
      }
    }

    type WeeklyCandidate = {
      account: AccountRuntime;
      modelConfirmed: boolean;
      weeklyResetAt: number;
      quota: number;
      tierRank: number;
    };

    const buildEntry = (
      account: AccountRuntime,
      modelConfirmed: boolean,
      atNow: number,
    ): WeeklyCandidate | null => {
      if (!this.isProviderEligibleForKey(account, modelKey)) return null;
      if (!this.isAvailableForModel(account, modelKey, atNow, autoScope)) return null;
      const quota = this.getModelQuota(account, modelKey);
      if (quota === 0 || !this.isFreshWindowAllowed(account, modelKey)) return null;
      return {
        account,
        modelConfirmed,
        weeklyResetAt: this.getWeeklyResetAtMs(account, modelKey, atNow),
        quota,
        tierRank: this.getTierRank(account),
      };
    };

    const candidateIndices = Array.from({ length: this.accounts.length }, (_, offset) =>
      excludeIdx >= 0 ? (excludeIdx + 1 + offset) % this.accounts.length : offset,
    );

    let bestConfirmed: WeeklyCandidate | null = null;
    const unprobed: WeeklyCandidate[] = [];

    for (const i of candidateIndices) {
      if (i === excludeIdx) continue;
      const account = this.accounts[i];
      const accountId = getAccountIdentity(account);
      const hasModel = agyModelCatalog.accountHasModel(accountId, autoScope.modelId, now);
      if (hasModel === false) continue;
      const entry = buildEntry(account, hasModel === true, now);
      if (!entry) continue;
      if (hasModel === true) {
        if (this.isBetterWeeklyResetCandidate(entry, bestConfirmed, policy)) {
          bestConfirmed = entry;
        }
      } else {
        unprobed.push(entry);
      }
    }

    if (unprobed.length === 0) return false;

    const rankedUnprobed = [...unprobed].sort((a, b) => {
      const aConfirmed = { ...a, modelConfirmed: true };
      const bConfirmed = { ...b, modelConfirmed: true };
      if (this.isBetterWeeklyResetCandidate(aConfirmed, bConfirmed, policy)) return -1;
      if (this.isBetterWeeklyResetCandidate(bConfirmed, aConfirmed, policy)) return 1;
      return 0;
    });

    let probesRun = 0;
    for (const candidate of rankedUnprobed) {
      if (probesRun >= AccountRotator.MAX_ON_DEMAND_AGY_OWNERSHIP_PROBES) break;
      const checkNow = probesRun > 0 ? Math.max(now, Date.now()) : now;
      const asConfirmed = { ...candidate, modelConfirmed: true };
      if (bestConfirmed && !this.isBetterWeeklyResetCandidate(asConfirmed, bestConfirmed, policy)) {
        break;
      }
      const accountId = getAccountIdentity(candidate.account);
      const currentHasModel = agyModelCatalog.accountHasModel(
        accountId,
        autoScope.modelId,
        checkNow,
      );
      if (currentHasModel !== null) {
        if (currentHasModel === true) {
          const refreshedEntry = buildEntry(candidate.account, true, checkNow);
          if (
            refreshedEntry &&
            this.isBetterWeeklyResetCandidate(refreshedEntry, bestConfirmed, policy)
          ) {
            bestConfirmed = refreshedEntry;
          }
        }
        continue;
      }
      const lastAttempt = this.agyOwnershipProbeAttemptedAt.get(candidate.account) ?? 0;
      if (checkNow - lastAttempt < AccountRotator.AGY_OWNERSHIP_PROBE_RETRY_COOLDOWN_MS) {
        continue;
      }
      this.agyOwnershipProbeAttemptedAt.set(candidate.account, checkNow);
      probesRun++;
      this.log(
        `[${modelKey}] Probing unverified AGY candidate ${candidate.account.config.label || candidate.account.config.email} for model '${autoScope.modelId}' before rotation`,
      );
      try {
        await this.pollAccountQuota(candidate.account, {
          agyRefreshMode: "full",
          forceRefresh: true,
        });
        this.lastServeQuotaRefreshAt.set(candidate.account, Date.now());
      } catch {
        // Non-fatal: candidate remains unconfirmed and confirmed accounts stay preferred.
      }
      const afterNow = Math.max(checkNow, Date.now());
      if (agyModelCatalog.accountHasModel(accountId, autoScope.modelId, afterNow) === true) {
        const refreshedEntry = buildEntry(candidate.account, true, afterNow);
        if (
          refreshedEntry &&
          this.isBetterWeeklyResetCandidate(refreshedEntry, bestConfirmed, policy)
        ) {
          bestConfirmed = refreshedEntry;
        }
      }
    }
    return probesRun > 0;
  }

  private pickBestModelAccount(
    modelKey: string,
    now: number,
    excludeIdx: number = -1,
    autoScope?: AutoAccountScope,
    fallbackTarget?: { fallbackKey: string; switchKey: string } | null,
  ): AccountRuntime | null {
    let best: AccountRuntime | null = null;
    let bestMetrics: {
      priority: number;
      quota: number;
      tier: number;
      health: number;
      distance: number;
      tokenRatio: number;
      hybridScore: number;
    } | null = null;
    const policy = this.config.routingPolicy || "timer-first";
    const sequentialOrder = this.isQuotaAwarePolicy(policy);
    const weeklyPriority = sequentialOrder && this.isWeeklyResetPriorityPool(modelKey);

    if (this.isSharedStickyPool(modelKey)) {
      const shared = this.accounts[this.defaultIndex];
      if (
        shared &&
        !this.isSharedAccountSpent(shared, modelKey, now) &&
        this.isProviderEligibleForKey(shared, modelKey) &&
        (!autoScope || this.evaluateModelAccess(shared.config, autoScope.providerId, autoScope.modelId).eligible)
      ) {
        if (!this.isAvailableForModel(shared, modelKey, now, autoScope)) {
          // Never spill onto a second account while the shared one only waits briefly.
          return null;
        }
        if (this.defaultIndex !== excludeIdx) {
          return shared;
        }
        // Caller explicitly excluded this available shared account (e.g. upstream 500):
        // fall through so we rotate to a different account instead of self-rotating.
      }
    } else if (policy === "sticky-quota") {
      const effectiveFallback =
        fallbackTarget !== undefined
          ? fallbackTarget
          : this.resolveFallbackTarget(modelKey, now, autoScope);
      const state = effectiveFallback
        ? this.toFallbackModelStateView(effectiveFallback.fallbackKey)
        : this.modelState.get(modelKey);
      const pinned =
        state
          ? this.accounts[state.activeAccountIndex]
          : undefined;
      if (this.isShortStickyCooldownAccount(pinned, modelKey, now, autoScope)) {
        // Keep per-provider sticky pools on their active account during brief
        // cooldowns instead of churning conversations onto a backup account.
        return null;
      }
    }

    let weeklyBest: {
      account: AccountRuntime;
      modelConfirmed: boolean;
      weeklyResetAt: number;
      quota: number;
      tierRank: number;
    } | null = null;
    let sequentialFreeBest: { account: AccountRuntime; quota: number } | null = null;
    let sequentialFallback: { account: AccountRuntime; quota: number } | null = null;
    const isBetterStickyCandidate = (
      quota: number,
      current: { account: AccountRuntime; quota: number } | null,
    ): boolean => {
      if (!current) return true;
      if (policy !== "sticky-quota") return false;
      const partialNew = quota > 0 && quota < 100;
      const partialCur = current.quota > 0 && current.quota < 100;
      if (partialNew !== partialCur) return partialNew;
      if (partialNew && partialCur) return quota < current.quota;
      return false;
    };
    const candidateIndices = sequentialOrder
      ? Array.from({ length: this.accounts.length }, (_, offset) =>
          excludeIdx >= 0
            ? (excludeIdx + 1 + offset) % this.accounts.length
            : offset,
        )
      : Array.from({ length: this.accounts.length }, (_, i) => i);

    for (const i of candidateIndices) {
      if (i === excludeIdx) continue;
      const account = this.accounts[i];
      if (!this.isProviderEligibleForKey(account, modelKey)) continue;
      if (!this.isAvailableForModel(account, modelKey, now, autoScope)) continue;

      const quota = this.getModelQuota(account, modelKey);
      if (quota === 0) continue;
      if (!this.isFreshWindowAllowed(account, modelKey)) continue;

      const priority = this.getModelTimerPriority(account, modelKey);
      const tier = this.getTierRank(account);
      const health = account.healthScore;
      const distance =
        excludeIdx >= 0
          ? (i - excludeIdx + this.accounts.length) % this.accounts.length
          : i + 1;
      const tokenSnapshot = this.getTokenBucketSnapshot(account, now);
      const tokenRatio =
        tokenSnapshot.capacity > 0
          ? tokenSnapshot.tokens / tokenSnapshot.capacity
          : 0;
      if (
        policy === "hybrid" &&
        tokenSnapshot.enabled &&
        tokenSnapshot.tokens < 1
      )
        continue;
      if (weeklyPriority) {
        const entry = {
          account,
          modelConfirmed: this.isModelConfirmedActiveForAccount(account, modelKey, autoScope),
          weeklyResetAt: this.getWeeklyResetAtMs(account, modelKey, now),
          quota,
          tierRank: tier,
        };
        if (this.isBetterWeeklyResetCandidate(entry, weeklyBest, policy)) {
          weeklyBest = entry;
        }
        continue;
      }
      if (sequentialOrder) {
        // Free accounts first; within each tier under sticky-quota, prefer
        // already-started accounts (0 < quota < 100, lowest remaining first)
        // so partially-drained weekly windows finish to 0% before opening fresh
        // 100% accounts. Ties and untouched 100% accounts keep circular order.
        if (this.getTierRank(account) === FREE_TIER_RANK) {
          if (isBetterStickyCandidate(quota, sequentialFreeBest)) {
            sequentialFreeBest = { account, quota };
          }
          if (policy !== "sticky-quota") return account;
          continue;
        }
        if (isBetterStickyCandidate(quota, sequentialFallback)) {
          sequentialFallback = { account, quota };
        }
        continue;
      }
      const metrics = {
        priority,
        quota,
        tier,
        health,
        distance,
        tokenRatio,
        hybridScore: this.calculateHybridScore(
          priority,
          quota,
          tier,
          health,
          tokenRatio,
          distance,
        ),
      };
      if (
        !bestMetrics ||
        this.compareRoutingCandidate(metrics, bestMetrics, policy)
      ) {
        best = account;
        bestMetrics = metrics;
      }
    }

    if (weeklyPriority) {
      return weeklyBest?.account ?? null;
    }
    if (sequentialOrder) {
      return sequentialFreeBest?.account ?? sequentialFallback?.account ?? null;
    }
    return best;
  }

  private pickLeastLoadedModelAccount(
    modelKey: string,
    now: number,
    autoScope?: AutoAccountScope,
  ): AccountRuntime | null {
    let best: AccountRuntime | null = null;
    let bestLoad = Infinity;
    let bestDistance = Infinity;
    let bestTier = Infinity;
    const policy = this.config.routingPolicy || "timer-first";

    for (let i = 0; i < this.accounts.length; i++) {
      const account = this.accounts[i];
      if (!this.isRoutableForModel(account, modelKey, now, autoScope)) continue;
      const load = account.inFlightRequests;
      const tier = this.getTierRank(account);
      const distance = this.requestCursorIndex < 0
        ? i
        : (i - this.requestCursorIndex + this.accounts.length) %
            this.accounts.length || this.accounts.length;
      // Concurrent balancing must keep tier-first's preference: load-balance
      // within the best eligible tier, and use lower tiers only as fallback.
      const betterTier = policy === "tier-first" && tier < bestTier;
      const sameTier = policy !== "tier-first" || tier === bestTier;
      if (
        betterTier ||
        (sameTier &&
          (load < bestLoad || (load === bestLoad && distance < bestDistance)))
      ) {
        best = account;
        bestLoad = load;
        bestDistance = distance;
        bestTier = tier;
      }
    }

    return best;
  }

  countModelAssignment(modelKey: string): void {
    const state = this.modelState.get(modelKey);
    if (state) {
      state.requestsOnActiveAccount++;
      this.scheduleStateSave();
    }
  }

  private shouldRotateBeforeRequest(
    account: AccountRuntime,
    modelKey: string,
    state: ModelRotationState | null,
  ): boolean {
    return (
      !!state &&
      this.shouldUseRequestCountRotation(account, modelKey) &&
      state.requestsOnActiveAccount >= this.config.requestsPerRotation
    );
  }

  private async rotateModelForRequest(
    modelKey: string,
    now: number = Date.now(),
    excludeIdx?: number,
    autoScope?: AutoAccountScope,
    attemptContext?: { switchCooldownUntil?: number },
    fallbackTarget?: { fallbackKey: string; switchKey: string } | null,
  ): Promise<AccountRuntime | null> {
    return this.rotateModel(modelKey, now, excludeIdx, true, autoScope, attemptContext, fallbackTarget);
  }

  private rollDailySafetyIfNeeded(now: number): void {
    const day = currentUtcDay(now);
    if (this.safetyDay === day) return;
    this.safetyDay = day;
    this.projectRequests = {};
    for (const account of this.accounts) {
      account.dailyRequestDay = day;
      account.dailyRequestCount = 0;
    }
  }

  private getAccountDailyCount(account: AccountRuntime, now: number): number {
    const day = currentUtcDay(now);
    if (account.dailyRequestDay !== day) {
      account.dailyRequestDay = day;
      account.dailyRequestCount = 0;
    }
    return account.dailyRequestCount;
  }

  private getProjectDailyCount(projectId: string, now: number): number {
    this.rollDailySafetyIfNeeded(now);
    if (!projectId) return 0;
    return this.projectRequests[projectId] ?? 0;
  }

  private getDailySafetyRejection(
    account: AccountRuntime,
    now: number,
  ): {
    reason: "daily-account-stop" | "daily-project-stop";
    detail: string;
  } | null {
    const resetIso = new Date(nextUtcDayStartMs(now)).toISOString();
    const accountCount = this.getAccountDailyCount(account, now);
    const accountLimit = this.config.dailyAccountStopRequests ?? 350;
    if (accountCount >= accountLimit) {
      return {
        reason: "daily-account-stop",
        detail: `daily account budget exhausted (${accountCount}/${accountLimit} upstream attempts; resets at ${resetIso})`,
      };
    }

    const projectId = this.getAccountProjectId(account);
    if (projectId) {
      const projectCount = this.getProjectDailyCount(projectId, now);
      const projectLimit = this.config.dailyProjectStopRequests ?? 1200;
      if (projectCount >= projectLimit) {
        return {
          reason: "daily-project-stop",
          detail: `daily project budget exhausted (${projectCount}/${projectLimit} upstream attempts; resets at ${resetIso})`,
        };
      }
    }

    return null;
  }

  private isDailySafetyStopped(account: AccountRuntime, now: number): boolean {
    return this.getDailySafetyRejection(account, now) !== null;
  }

  private getProjectIdForModel(
    account: AccountRuntime,
    modelKey: string,
  ): string {
    return getProviderProjectId(
      account.config,
      getProviderIdForPoolKey(modelKey),
    );
  }

  private getAccountProjectId(account: AccountRuntime): string {
    return getProviderProjectId(account.config, DEFAULT_PROVIDER);
  }

  private getProjectInFlight(modelKey: string, projectId: string): number {
    if (!projectId) return 0;
    return this.accounts
      .filter(
        (account) => this.getProjectIdForModel(account, modelKey) === projectId,
      )
      .reduce(
        (sum, account) => sum + (account.inFlightByModel[modelKey] ?? 0),
        0,
      );
  }

  private isProjectModelBreakerActive(
    projectId: string,
    modelKey: string,
    now: number,
  ): boolean {
    if (!projectId) return false;
    const until =
      this.projectModelBreakers[projectModelKey(projectId, modelKey)] ?? 0;
    if (until <= now) {
      if (until > 0)
        delete this.projectModelBreakers[projectModelKey(projectId, modelKey)];
      return false;
    }
    return true;
  }

  private isModelBreakerActive(modelKey: string, now: number): boolean {
    const until = this.modelBreakers[modelKey] ?? 0;
    if (until <= now) {
      if (until > 0) delete this.modelBreakers[modelKey];
      return false;
    }
    return true;
  }

  private getUnavailableReasonForModel(
    account: AccountRuntime,
    modelKey: string,
    now: number,
    ignoreConcurrency = false,
  ): string | null {
    const projectId = this.getProjectIdForModel(account, modelKey);
    const quotaStateKey = this.resolveAccountQuotaStateKey(account, modelKey);
    if (this.isModelBreakerActive(quotaStateKey, now))
      return "model circuit breaker active";
    if (this.isProjectModelBreakerActive(projectId, quotaStateKey, now))
      return "project circuit breaker active";
    if (
      projectId &&
      !ignoreConcurrency &&
      this.getProjectInFlight(modelKey, projectId) >=
      (this.config.maxConcurrentRequestsPerProjectModel ?? 5)
    )
      return "project concurrency limit reached";
    const dailySafety = this.getDailySafetyRejection(account, now);
    if (dailySafety) return dailySafety.detail;
    return null;
  }

  private getAccountStatusForUi(
    account: AccountRuntime,
    now: number,
    activeForModels: string[],
  ): AccountStatus["status"] {
    const defaultCooldownActive =
      (account.cooldownsByModel.__default__ ?? 0) > now;
    if (account.flagged) return "flagged";
    if (account.disabled) return "disabled";
    const providers = (account.config.credentials ?? []).map((credential) => credential.provider);
    if (providers.length > 0 && providers.every((id) => this.isProviderOffForAccount(account, id))) {
      return "off";
    }
    if (account.consecutiveErrors > 0 && !account.disabled) return "error";
    // Pool cooldowns stay visible in cooldownsByModel but must not make the
    // whole account unavailable for unrelated quota pools.
    if (defaultCooldownActive) return "cooldown";
    if (this.isDailySafetyStopped(account, now)) return "exhausted";
    if (activeForModels.length > 0) return "active";
    return "ready";
  }

  private mapRoutingRejection(reason: string): {
    reason: RoutingRejectionReason;
    detail: string;
  } {
    if (reason === "model circuit breaker active")
      return { reason: "model-breaker", detail: reason };
    if (reason === "project circuit breaker active")
      return { reason: "project-breaker", detail: reason };
    if (reason === "project concurrency limit reached")
      return { reason: "project-concurrency", detail: reason };
    if (reason.startsWith("daily account budget exhausted"))
      return { reason: "daily-account-stop", detail: reason };
    if (reason.startsWith("daily project budget exhausted"))
      return { reason: "daily-project-stop", detail: reason };
    return { reason: "cooldown", detail: reason };
  }

  private getRoutingRejectionForModel(
    account: AccountRuntime,
    modelKey: string,
    now: number,
    policy: Config["routingPolicy"],
    ignoreConcurrency = false,
    autoScope?: AutoAccountScope,
  ): { reason: RoutingRejectionReason; detail: string } | null {
    if (account.disabled)
      return { reason: "disabled", detail: "account disabled" };
    if (account.flagged)
      return { reason: "flagged", detail: "account quarantined or flagged" };
    if (autoScope) {
      if (autoScope.retryAccountId && autoScope.retryAccountId !== getAccountIdentity(account)) {
        return { reason: "provider-ineligible", detail: "retry pinned to another account" };
      }
      if (autoScope.throttledAccountIds?.has(getAccountIdentity(account))) {
        return { reason: "provider-ineligible", detail: "already throttled on this request" };
      }
      const access = this.evaluateModelAccess(
        account.config,
        autoScope.providerId,
        autoScope.modelId,
      );
      if (!access.eligible) {
        return {
          reason: "provider-ineligible",
          detail: `model access policy: ${access.reason}`,
        };
      }
    }
    const providerRejection = this.getProviderEligibilityRejection(
      account,
      modelKey,
      now,
    );
    if (providerRejection) return providerRejection;
    const defaultCooldown = account.cooldownsByModel["__default__"] ?? 0;
    if (defaultCooldown > now)
      return { reason: "cooldown", detail: "default cooldown active" };
    const modelCooldown = this.getAccountModelCooldown(account, modelKey);
    if (modelCooldown > now)
      return { reason: "cooldown", detail: "model cooldown active" };
    // Ollama Cloud quota pools impose no per-account
    // concurrency limit — the in-flight check would otherwise wedge
    // long-running streams while the same model on another account is
    // still serving. Antigravity keeps the per-account limit.
    if (
      !ignoreConcurrency &&
      !isOllamaQuotaPoolKey(modelKey) &&
      account.inFlightRequests >=
      (this.config.maxConcurrentRequestsPerAccount ?? 5)
    ) {
      return {
        reason: "account-concurrency",
        detail: "account concurrency limit reached",
      };
    }
    const unavailable = this.getUnavailableReasonForModel(
      account,
      modelKey,
      now,
      ignoreConcurrency,
    );
    if (unavailable) return this.mapRoutingRejection(unavailable);
    if (this.getModelQuota(account, modelKey) === 0)
      return {
        reason: "quota-zero",
        detail: "quota is exhausted for this model",
      };
    if (!this.isFreshWindowAllowed(account, modelKey))
      return {
        reason: "fresh-window-blocked",
        detail: "fresh window is blocked by operator policy",
      };
    if (policy === "hybrid") {
      const snapshot = this.getTokenBucketSnapshot(account, now);
      if (snapshot.enabled && snapshot.tokens < 1) {
        return {
          reason: "token-bucket-empty",
          detail: "local token bucket is empty",
        };
      }
    }
    return null;
  }

  private summarizeRoutingRejections(
    diagnostics: RoutingAccountDiagnostic[],
  ): string[] {
    const priority: RoutingRejectionReason[] = [
      "model-breaker",
      "project-breaker",
      "daily-account-stop",
      "daily-project-stop",
      "cooldown",
      "account-concurrency",
      "project-concurrency",
      "token-bucket-empty",
      "fresh-window-blocked",
      "quota-zero",
      "provider-ineligible",
      "flagged",
      "disabled",
    ];
    const grouped = new Map<RoutingRejectionReason, Map<string, number>>();

    for (const entry of diagnostics) {
      if (!entry.rejectedReason) continue;
      const details =
        grouped.get(entry.rejectedReason) ?? new Map<string, number>();
      const detail = entry.rejectedDetail || entry.rejectedReason;
      details.set(detail, (details.get(detail) ?? 0) + 1);
      grouped.set(entry.rejectedReason, details);
    }

    const orderedReasons = [
      ...priority.filter((reason) => grouped.has(reason)),
      ...Array.from(grouped.keys()).filter(
        (reason) => !priority.includes(reason),
      ),
    ];
    const summaries: string[] = [];
    for (const reason of orderedReasons) {
      const details = grouped.get(reason);
      if (!details) continue;
      for (const [detail, count] of details.entries()) {
        summaries.push(`${count} account${count === 1 ? "" : "s"}: ${detail}`);
      }
    }

    return summaries;
  }

  private compareRoutingCandidate(
    candidate: {
      priority: number;
      quota: number;
      tier: number;
      health: number;
      distance: number;
      tokenRatio: number;
      hybridScore: number;
    },
    best: {
      priority: number;
      quota: number;
      tier: number;
      health: number;
      distance: number;
      tokenRatio: number;
      hybridScore: number;
    },
    policy: Config["routingPolicy"],
  ): boolean {
    if (this.isQuotaAwarePolicy(policy)) {
      return candidate.distance < best.distance;
    }
    if (policy === "hybrid") {
      return (
        candidate.hybridScore > best.hybridScore ||
        (candidate.hybridScore === best.hybridScore &&
          candidate.priority < best.priority) ||
        (candidate.hybridScore === best.hybridScore &&
          candidate.priority === best.priority &&
          candidate.distance < best.distance)
      );
    }
    if (policy === "tier-first") {
      return (
        candidate.tier < best.tier ||
        (candidate.tier === best.tier && candidate.quota > best.quota) ||
        (candidate.tier === best.tier &&
          candidate.quota === best.quota &&
          candidate.priority < best.priority) ||
        (candidate.tier === best.tier &&
          candidate.quota === best.quota &&
          candidate.priority === best.priority &&
          candidate.health > best.health) ||
        (candidate.tier === best.tier &&
          candidate.quota === best.quota &&
          candidate.priority === best.priority &&
          candidate.health === best.health &&
          candidate.tokenRatio > best.tokenRatio) ||
        (candidate.tier === best.tier &&
          candidate.quota === best.quota &&
          candidate.priority === best.priority &&
          candidate.health === best.health &&
          candidate.tokenRatio === best.tokenRatio &&
          candidate.distance < best.distance)
      );
    }
    if (policy === "quota-first") {
      return (
        candidate.quota > best.quota ||
        (candidate.quota === best.quota &&
          candidate.priority < best.priority) ||
        (candidate.quota === best.quota &&
          candidate.priority === best.priority &&
          candidate.tier < best.tier) ||
        (candidate.quota === best.quota &&
          candidate.priority === best.priority &&
          candidate.tier === best.tier &&
          candidate.health > best.health) ||
        (candidate.quota === best.quota &&
          candidate.priority === best.priority &&
          candidate.tier === best.tier &&
          candidate.health === best.health &&
          candidate.tokenRatio > best.tokenRatio) ||
        (candidate.quota === best.quota &&
          candidate.priority === best.priority &&
          candidate.tier === best.tier &&
          candidate.health === best.health &&
          candidate.tokenRatio === best.tokenRatio &&
          candidate.distance < best.distance)
      );
    }
    return (
      candidate.priority < best.priority ||
      (candidate.priority === best.priority && candidate.quota > best.quota) ||
      (candidate.priority === best.priority &&
        candidate.quota === best.quota &&
        candidate.tier < best.tier) ||
      (candidate.priority === best.priority &&
        candidate.quota === best.quota &&
        candidate.tier === best.tier &&
        candidate.health > best.health) ||
      (candidate.priority === best.priority &&
        candidate.quota === best.quota &&
        candidate.tier === best.tier &&
        candidate.health === best.health &&
        candidate.tokenRatio > best.tokenRatio) ||
      (candidate.priority === best.priority &&
        candidate.quota === best.quota &&
        candidate.tier === best.tier &&
        candidate.health === best.health &&
        candidate.tokenRatio === best.tokenRatio &&
        candidate.distance < best.distance)
    );
  }

  private calculateHybridScore(
    priority: number,
    quota: number,
    tier: number,
    health: number,
    tokenRatio: number,
    distance: number,
  ): number {
    const timerScore = (4 - priority) * 35;
    const quotaScore = Math.max(0, quota) * 0.7;
    const tierScore = Math.max(0, 4 - tier) * 13.5;
    const healthScore = Math.max(0, Math.min(1, health)) * 25;
    const tokenScore = Math.max(0, Math.min(1, tokenRatio)) * 20;
    const lruScore = Math.max(0, 10 - distance);
    return Number(
      (
        timerScore +
        quotaScore +
        tierScore +
        healthScore +
        tokenScore +
        lruScore
      ).toFixed(3),
    );
  }

  private buildRoutingDiagnostics(
    modelKey: string,
    now: number,
    autoScope?: AutoAccountScope,
  ): RoutingModelDiagnostics {
    const policy = this.config.routingPolicy || "timer-first";
    const weeklyPriority =
      this.isQuotaAwarePolicy(policy) && this.isWeeklyResetPriorityPool(modelKey);
    let selectedEmail: string | null = null;
    let selectedScore = -Infinity;
    let selectedWeekly: {
      account: AccountRuntime;
      modelConfirmed: boolean;
      weeklyResetAt: number;
      quota: number;
      tierRank: number;
    } | null = null;
    let selectedMetrics: {
      priority: number;
      quota: number;
      tier: number;
      health: number;
      distance: number;
      tokenRatio: number;
      hybridScore: number;
    } | null = null;
    const diagnostics: RoutingAccountDiagnostic[] = [];

    for (let i = 0; i < this.accounts.length; i++) {
      const account = this.accounts[i];
      const activeForModels: string[] = [];
      for (const [model, mState] of this.modelState.entries()) {
        if (
          this.accounts[mState.activeAccountIndex] === account &&
          this.isRoutableForModel(account, model, now)
        )
          activeForModels.push(model);
      }
      const status = this.getAccountStatusForUi(account, now, activeForModels);
      const rejection = this.getRoutingRejectionForModel(
        account,
        modelKey,
        now,
        policy,
        false,
        autoScope,
      );
      const snapshot = this.getTokenBucketSnapshot(account, now);
      const priority = rejection
        ? null
        : this.getModelTimerPriority(account, modelKey);
      const quota = rejection ? null : this.getModelQuota(account, modelKey);
      const tierRank = this.getTierRank(account);
      const distance = i + 1;
      const healthBreakdown = this.getHealthScoreBreakdown(account, now);
      const tokenRatio =
        snapshot.capacity > 0 ? snapshot.tokens / snapshot.capacity : 0;
      const hybridScore =
        rejection || priority === null || quota === null
          ? null
          : this.calculateHybridScore(
              priority,
              quota,
              tierRank,
              healthBreakdown.score,
              tokenRatio,
              distance,
            );

      diagnostics.push({
        id: getAccountIdentity(account),
        email: account.config.email,
        label: account.config.label || account.config.email,
        status,
        score: hybridScore,
        timerPriority: priority,
        quota,
        tier: account.config.tier || "unknown",
        healthScore: healthBreakdown.score,
        healthBreakdown,
        distance: rejection ? null : distance,
        tokenBucket: snapshot,
        rejectedReason: rejection?.reason ?? null,
        rejectedDetail: rejection?.detail ?? null,
      });

      if (
        rejection ||
        priority === null ||
        quota === null ||
        hybridScore === null
      )
        continue;
      const metrics = {
        priority,
        quota,
        tier: tierRank,
        health: healthBreakdown.score,
        distance,
        tokenRatio,
        hybridScore,
      };
      if (weeklyPriority) {
        const candidateWeekly = {
          account,
          modelConfirmed: false,
          weeklyResetAt: this.getWeeklyResetAtMs(account, modelKey, now),
          quota,
          tierRank,
        };
        if (this.isBetterWeeklyResetCandidate(candidateWeekly, selectedWeekly, policy)) {
          selectedWeekly = candidateWeekly;
          selectedMetrics = metrics;
          selectedScore = hybridScore;
          selectedEmail = account.config.email;
        }
      } else if (
        !selectedMetrics ||
        this.compareRoutingCandidate(metrics, selectedMetrics, policy)
      ) {
        selectedMetrics = metrics;
        selectedScore = hybridScore;
        selectedEmail = account.config.email;
      }
    }

    const availableCandidates = diagnostics.filter(
      (entry) => !entry.rejectedReason,
    ).length;
    const rejectedCandidates = diagnostics.length - availableCandidates;
    let reason = selectedEmail
      ? `Best route is ${selectedEmail} using ${policy}.`
      : "No routable account is available for this model.";
    if (!selectedEmail) {
      const reasons = this.summarizeRoutingRejections(diagnostics).slice(0, 5);
      if (reasons.length > 0) reason += ` ${reasons.join("; ")}.`;
    } else if (policy === "hybrid") {
      reason = `Best route is ${selectedEmail} using hybrid score ${selectedScore.toFixed(1)}.`;
    }

    return {
      modelKey,
      policy,
      selectedEmail,
      reason,
      availableCandidates,
      rejectedCandidates,
      accounts: diagnostics,
    };
  }

  // =========================================================================
  // Account Selection (per-model)
  // =========================================================================

  async getActiveAccount(
    model?: string,
    signal?: AbortSignal,
    providerId?: string,
    autoScope?: AutoAccountScope,
    onLease?: (modelKey: string) => void,
  ): Promise<AccountRuntime | null> {
    if (signal?.aborted) return null;
    autoScope ??= this.getExplicitAccessScope(model, providerId);
    const queueKey = this.getRequestQueueKey(model, providerId, autoScope);
    if (
      this.hasQueuedRequest(queueKey) ||
      this.isConcurrencySaturated(model, providerId, autoScope)
    ) {
      return this.enqueueAccountRequest(model, signal, queueKey, providerId, autoScope, onLease);
    }

    const attemptContext: { switchCooldownUntil?: number } = {};
    const account = await this.tryGetActiveAccount(model, providerId, autoScope, onLease, attemptContext);
    if (account) return account;
    const switchWaitMs = attemptContext.switchCooldownUntil
      ? attemptContext.switchCooldownUntil - Date.now()
      : 0;
    if (
      this.isConcurrencySaturated(model, providerId, autoScope) ||
      (switchWaitMs > 0 && switchWaitMs <= AccountRotator.MAX_SWITCH_COOLDOWN_QUEUE_WAIT_MS)
    ) {
      return this.enqueueAccountRequest(model, signal, queueKey, providerId, autoScope, onLease);
    }
    return null;
  }

  /** Keep fairness within a provider pool without making unrelated providers wait. */
  private getRequestQueueKey(
    model?: string,
    providerId?: string,
    autoScope?: AutoAccountScope,
  ): string {
    if (!model) return DEFAULT_PROVIDER;
    const modelKey = this.resolveRequestPoolKey(model, providerId);
    const resolvedProviderId = providerId ?? getProviderIdForPoolKey(modelKey);
    const fallbackTarget = this.resolveFallbackTarget(
      modelKey,
      Date.now(),
      autoScope ?? this.getExplicitAccessScope(model, resolvedProviderId),
      resolvedProviderId,
    );
    if (fallbackTarget) return fallbackTarget.fallbackKey;
    if (resolvedProviderId === ANTIGRAVITY_AGY_PROVIDER_ID && modelKey) {
      return modelKey;
    }
    return resolvedProviderId;
  }

  private hasQueuedRequest(queueKey: string): boolean {
    return this.requestWaiters.some((waiter) => waiter.queueKey === queueKey);
  }

  private enqueueAccountRequest(
    model?: string,
    signal?: AbortSignal,
    queueKey = this.getRequestQueueKey(model, undefined, undefined),
    providerId?: string,
    autoScope?: AutoAccountScope,
    onLease?: (modelKey: string) => void,
  ): Promise<AccountRuntime | null> {
    if (signal?.aborted) return Promise.resolve(null);

    return new Promise<AccountRuntime | null>((resolve, reject) => {
      const waiter = {} as AccountRequestWaiter;
      waiter.queueKey = queueKey;
      waiter.model = model;
      waiter.providerId = providerId;
      waiter.autoScope = autoScope;
      waiter.signal = signal;
      waiter.onLease = onLease;
      waiter.resolve = resolve;
      waiter.reject = reject;
      waiter.timer = setTimeout(() => {
        if (!this.removeAccountRequestWaiter(waiter)) return;
        resolve(null);
        this.requestWaiterDrain();
      }, REQUEST_QUEUE_TIMEOUT_MS);
      waiter.onAbort = () => {
        if (!this.removeAccountRequestWaiter(waiter)) return;
        resolve(null);
        this.requestWaiterDrain();
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.requestWaiters.push(waiter);
      this.requestWaiterDrain();
    });
  }

  private removeAccountRequestWaiter(waiter: AccountRequestWaiter): boolean {
    const index = this.requestWaiters.indexOf(waiter);
    if (index < 0) return false;
    this.requestWaiters.splice(index, 1);
    clearTimeout(waiter.timer);
    if (waiter.onAbort) {
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
    }
    if (this.requestWaiters.length === 0) this.clearRequestWaiterWake();
    return true;
  }

  private settleAccountRequestWaiter(
    waiter: AccountRequestWaiter,
    account: AccountRuntime | null,
  ): void {
    if (!this.removeAccountRequestWaiter(waiter)) return;
    waiter.resolve(account);
  }

  private rejectAccountRequestWaiter(
    waiter: AccountRequestWaiter,
    error: unknown,
  ): void {
    if (!this.removeAccountRequestWaiter(waiter)) return;
    waiter.reject(error);
  }

  private clearRequestWaiterWake(): void {
    if (this.requestWaiterWakeTimer) clearTimeout(this.requestWaiterWakeTimer);
    this.requestWaiterWakeTimer = null;
    this.requestWaiterWakeAt = 0;
  }

  private scheduleRequestWaiterWake(wakeAt: number): void {
    if (this.requestWaiters.length === 0) return;
    if (
      this.requestWaiterWakeTimer &&
      this.requestWaiterWakeAt > 0 &&
      this.requestWaiterWakeAt <= wakeAt
    ) {
      return;
    }
    this.clearRequestWaiterWake();
    this.requestWaiterWakeAt = wakeAt;
    const delayMs = Math.min(
      MAX_NODE_TIMEOUT_MS,
      Math.max(1, wakeAt - Date.now()),
    );
    this.requestWaiterWakeTimer = setTimeout(() => {
      this.requestWaiterWakeTimer = null;
      if (this.requestWaiters.length === 0) {
        this.requestWaiterWakeAt = 0;
        return;
      }
      if (Date.now() < wakeAt) {
        this.scheduleRequestWaiterWake(wakeAt);
        return;
      }
      this.requestWaiterWakeAt = 0;
      this.requestWaiterDrain();
    }, delayMs);
    this.requestWaiterWakeTimer.unref?.();
  }

  private requestWaiterDrain(): void {
    if (this.requestWaiters.length === 0) return;
    this.clearRequestWaiterWake();
    this.requestWaiterDrainRequested = true;
    if (!this.drainingRequestWaiters) void this.drainAccountRequestWaiters();
  }

  private async drainAccountRequestWaiters(): Promise<void> {
    if (this.drainingRequestWaiters) return;
    this.drainingRequestWaiters = true;
    try {
      let progressed: boolean;
      do {
        this.requestWaiterDrainRequested = false;
        progressed = false;
        const queueKeys = [
          ...new Set(this.requestWaiters.map((waiter) => waiter.queueKey)),
        ];
        for (const queueKey of queueKeys) {
          const queueWaiters = this.requestWaiters.filter(
            (candidate) => candidate.queueKey === queueKey,
          );
          for (const waiter of queueWaiters) {
            if (!this.requestWaiters.includes(waiter)) continue;
            if (waiter.signal?.aborted) {
              this.settleAccountRequestWaiter(waiter, null);
              progressed = true;
              continue;
            }

            let leasedModelKey: string | undefined;
            let account: AccountRuntime | null;
            const attemptContext: { switchCooldownUntil?: number } = {};
            try {
              account = await this.tryGetActiveAccount(
                waiter.model,
                waiter.providerId,
                waiter.autoScope,
                (key) => {
                  leasedModelKey = key;
                },
                attemptContext,
              );
            } catch (error) {
              this.rejectAccountRequestWaiter(waiter, error);
              progressed = true;
              continue;
            }

            if (!this.requestWaiters.includes(waiter)) {
              if (account) {
                this.finishRequest(
                  account,
                  leasedModelKey ??
                    (waiter.model
                      ? this.resolveRequestPoolKey(waiter.model, waiter.providerId)
                      : undefined),
                  waiter.providerId,
                );
              }
              progressed = true;
              continue;
            }
            if (account) {
              if (leasedModelKey !== undefined) waiter.onLease?.(leasedModelKey);
              this.settleAccountRequestWaiter(waiter, account);
              progressed = true;
              break;
            }
            if (this.requestWaiterDrainRequested) {
              progressed = true;
              break;
            }
            const now = Date.now();
            const switchCooldownUntil = attemptContext.switchCooldownUntil;
            const hasBoundedSwitchWait =
              switchCooldownUntil !== undefined &&
              switchCooldownUntil > now &&
              switchCooldownUntil - now <= AccountRotator.MAX_SWITCH_COOLDOWN_QUEUE_WAIT_MS;
            const hasUnboundedSwitchWait =
              switchCooldownUntil !== undefined &&
              switchCooldownUntil - now > AccountRotator.MAX_SWITCH_COOLDOWN_QUEUE_WAIT_MS;
            let wakeAt = this.getNextRequestAvailabilityAt(waiter.model, waiter.providerId, waiter.autoScope);
            if (hasUnboundedSwitchWait) {
              if (wakeAt === switchCooldownUntil) {
                wakeAt = null;
              }
            } else if (hasBoundedSwitchWait) {
              const switchWakeAt = switchCooldownUntil;
              wakeAt = wakeAt === null ? switchWakeAt : Math.min(wakeAt, switchWakeAt);
            }
            const saturated = this.isConcurrencySaturated(waiter.model, waiter.providerId, waiter.autoScope);
            if (!saturated && (hasUnboundedSwitchWait || wakeAt === null)) {
              this.settleAccountRequestWaiter(waiter, null);
              progressed = true;
              continue;
            }
            if (wakeAt !== null) this.scheduleRequestWaiterWake(wakeAt);
            // Block tail waiters behind a concurrency-saturated head (FIFO fairness),
            // but let other pools proceed when the head is only parked on a pool cooldown.
            if (saturated) break;
          }
        }
      } while (progressed || this.requestWaiterDrainRequested);
    } finally {
      this.drainingRequestWaiters = false;
      if (this.requestWaiterDrainRequested) this.requestWaiterDrain();
    }
  }

  private getStickyConcurrencyTarget(
    modelKey: string,
    now: number,
    autoScope?: AutoAccountScope,
    fallbackTarget?: { fallbackKey: string; switchKey: string } | null,
  ): AccountRuntime | null {
    const policy = this.config.routingPolicy || "timer-first";
    if (policy !== "sticky-quota") return null;

    const effectiveFallback =
      fallbackTarget !== undefined
        ? fallbackTarget
        : this.resolveFallbackTarget(modelKey, now, autoScope);
    const state = effectiveFallback
      ? this.toFallbackModelStateView(effectiveFallback.fallbackKey)
      : this.modelState.get(modelKey);
    const providerId = getProviderIdForPoolKey(modelKey);
    const isPermanentlyGone = (account: AccountRuntime | undefined): boolean =>
      !account ||
      account.disabled ||
      account.flagged ||
      Boolean(account.invalidProviders?.[providerId]) ||
      this.getModelQuota(account, modelKey) === 0;
    const isEligibleIgnoringConcurrency = (
      account: AccountRuntime | undefined,
    ): account is AccountRuntime =>
      Boolean(
        account &&
          this.getRoutingRejectionForModel(
            account,
            modelKey,
            now,
            policy,
            true,
            autoScope,
          ) === null,
      );

    if (state) {
      const preferred =
        state.stickyAccountIndex !== undefined
          ? this.accounts[state.stickyAccountIndex]
          : undefined;
      if (!isPermanentlyGone(preferred) && isEligibleIgnoringConcurrency(preferred)) {
        return preferred;
      }
      const current = this.accounts[state.activeAccountIndex];
      if (current && current !== preferred && isEligibleIgnoringConcurrency(current)) {
        return current;
      }
      return null;
    }

    if (this.isWeeklyResetPriorityPool(modelKey) && !this.isSharedStickyPool(modelKey)) {
      let bestCandidate: {
        account: AccountRuntime;
        modelConfirmed: boolean;
        weeklyResetAt: number;
        quota: number;
        tierRank: number;
      } | null = null;
      for (const account of this.accounts) {
        if (!isEligibleIgnoringConcurrency(account)) continue;
        const quota = this.getModelQuota(account, modelKey);
        if (quota === 0 || !this.isFreshWindowAllowed(account, modelKey)) continue;
        const candidate = {
          account,
          modelConfirmed: this.isModelConfirmedActiveForAccount(account, modelKey, autoScope),
          weeklyResetAt: this.getWeeklyResetAtMs(account, modelKey, now),
          quota,
          tierRank: this.getTierRank(account),
        };
        if (this.isBetterWeeklyResetCandidate(candidate, bestCandidate, policy)) {
          bestCandidate = candidate;
        }
      }
      return bestCandidate?.account ?? null;
    }

    const defaultAcc = this.accounts[this.defaultIndex];
    if (isEligibleIgnoringConcurrency(defaultAcc)) {
      return defaultAcc;
    }
    return this.accounts.find((account) => isEligibleIgnoringConcurrency(account)) ?? null;
  }

  private isConcurrencySaturated(
    model?: string,
    providerId?: string,
    autoScope?: AutoAccountScope,
  ): boolean {
    const now = Date.now();
    if (this.isProtectivePauseActive(now)) return false;
    const modelKey = model ? this.resolveRequestPoolKey(model, providerId) : null;
    if (!modelKey) return false;
    const policy = this.config.routingPolicy || "timer-first";

    if (policy === "sticky-quota") {
      this.pinSharedStickyAccount(modelKey, now, autoScope);
      const stickyTarget = this.getStickyConcurrencyTarget(modelKey, now, autoScope);
      if (stickyTarget) {
        const stickyRejection = this.getRoutingRejectionForModel(
          stickyTarget,
          modelKey,
          now,
          policy,
          false,
          autoScope,
        );
        if (
          stickyRejection &&
          (stickyRejection.reason === "account-concurrency" ||
            stickyRejection.reason === "project-concurrency")
        ) {
          return true;
        }
      }
    }

    let concurrencyBlocked = false;
    for (const account of this.accounts) {
      if (
        this.getRoutingRejectionForModel(
          account,
          modelKey,
          now,
          policy,
          true,
          autoScope,
        )
      ) {
        continue;
      }
      const rejection = this.getRoutingRejectionForModel(
        account,
        modelKey,
        now,
        policy,
        false,
        autoScope,
      );
      if (!rejection) return false;
      if (
        rejection.reason === "account-concurrency" ||
        rejection.reason === "project-concurrency"
      ) {
        concurrencyBlocked = true;
      }
    }
    return concurrencyBlocked;
  }

  // Try to reserve an account immediately. The public method queues only
  // when every otherwise-eligible account is blocked by concurrency.
  private async tryGetActiveAccount(
    model?: string,
    providerId?: string,
    autoScope?: AutoAccountScope,
    onLease?: (modelKey: string) => void,
    attemptContext?: { switchCooldownUntil?: number },
  ): Promise<AccountRuntime | null> {
    const now = Date.now();
    if (this.accounts.length === 0) return null;
    if (this.isProtectivePauseActive(now)) return null;

    const modelKey = model ? this.resolveRequestPoolKey(model, providerId) : null;
    const account = await this.tryGetActiveAccountWithKey(
      modelKey,
      now,
      providerId,
      autoScope,
      attemptContext,
    );
    if (account) {
      onLease?.(modelKey ?? "__default__");
    }
    return account;
  }

  private isSharedStickyPool(modelKey: string): boolean {
    return (
      (this.config.routingPolicy || "timer-first") === "sticky-quota" &&
      getProviderIdForPoolKey(modelKey) === DEFAULT_PROVIDER
    );
  }

  private isShortStickyCooldownAccount(
    account: AccountRuntime | undefined,
    modelKey: string,
    now: number,
    autoScope?: AutoAccountScope,
  ): boolean {
    if (!account) return false;
    const policy = this.config.routingPolicy || "timer-first";
    const rejection = this.getRoutingRejectionForModel(
      account,
      modelKey,
      now,
      policy,
      false,
      autoScope,
    );
    if (rejection?.reason !== "cooldown") return false;
    // getRoutingRejectionForModel checks cooldowns before breakers/quota-zero, so
    // still rotate when quota hit zero or a non-cooldown hard stop is active.
    if (
      this.isDailySafetyStopped(account, now) ||
      this.getModelQuota(account, modelKey) === 0 ||
      !this.isFreshWindowAllowed(account, modelKey) ||
      this.getUnavailableReasonForModel(account, modelKey, now, true) !== null
    ) {
      return false;
    }
    const providerId = getProviderIdForPoolKey(modelKey);
    const cooldown = Math.max(
      account.cooldownsByModel["__default__"] ?? 0,
      this.getAccountModelCooldown(account, modelKey),
      account.providerCooldowns?.[providerId] ?? 0,
    );
    return (
      cooldown > now &&
      cooldown - now <= AccountRotator.SHARED_ACCOUNT_SHORT_COOLDOWN_MS
    );
  }

  /** True once the shared account cannot serve this pool until a reset. */
  private isSharedAccountSpent(account: AccountRuntime | undefined, modelKey: string, now: number): boolean {
    const providerId = getProviderIdForPoolKey(modelKey);
    if (
      !account ||
      account.disabled ||
      account.flagged ||
      account.invalidProviders?.[providerId] ||
      this.isProviderOffForAccount(account, providerId)
    ) {
      return true;
    }
    if (this.isDailySafetyStopped(account, now)) return true;
    if (this.getModelQuota(account, modelKey) === 0) return true;
    const cooldown = Math.max(
      account.cooldownsByModel["__default__"] ?? 0,
      this.getAccountModelCooldown(account, modelKey),
      account.providerCooldowns?.[providerId] ?? 0,
    );
    return cooldown - now > AccountRotator.SHARED_ACCOUNT_SHORT_COOLDOWN_MS;
  }

  /** sticky-quota: every Antigravity model pool follows one shared account. */
  private pinSharedStickyAccount(
    modelKey: string,
    now: number,
    autoScope?: AutoAccountScope,
  ): void {
    if (!this.isSharedStickyPool(modelKey)) return;
    const shared = this.accounts[this.defaultIndex];
    if (
      !shared ||
      this.isSharedAccountSpent(shared, modelKey, now) ||
      !this.isProviderEligibleForKey(shared, modelKey) ||
      (autoScope && !this.evaluateModelAccess(shared.config, autoScope.providerId, autoScope.modelId).eligible)
    ) {
      return;
    }
    const state = this.modelState.get(modelKey);
    if (
      state?.activeAccountIndex === this.defaultIndex &&
      state.stickyAccountIndex === this.defaultIndex
    ) {
      return;
    }
    this.modelState.set(modelKey, {
      activeAccountIndex: this.defaultIndex,
      stickyAccountIndex: this.defaultIndex,
      quotaAtRotationStart: this.getModelQuota(shared, modelKey),
      requestsOnActiveAccount: 0,
    });
    this.scheduleStateSave();
  }

  private async tryGetActiveAccountWithKey(
    modelKey: string | null,
    now: number,
    providerId?: string,
    autoScope?: AutoAccountScope,
    attemptContext?: { switchCooldownUntil?: number },
  ): Promise<AccountRuntime | null> {
    if (modelKey) this.pinSharedStickyAccount(modelKey, now, autoScope);
    const resolvedProviderId =
      providerId ?? (modelKey ? getProviderIdForPoolKey(modelKey) : undefined);
    const fallbackTarget = modelKey
      ? this.resolveFallbackTarget(modelKey, now, autoScope, resolvedProviderId)
      : null;
    // A transient retry belongs to this request. Another request may have moved
    // the pool pin while we waited; leave that assignment untouched.
    if (autoScope?.retryAccountId && modelKey) {
      const retry = this.accounts[this.resolveAccountIndexByIdentity(autoScope.retryAccountId)];
      if (!retry || this.getRoutingRejectionForModel(retry, modelKey, now, this.config.routingPolicy, false, autoScope)) {
        return null;
      }
      const switchKey = fallbackTarget?.switchKey ?? this.resolveSwitchCooldownScopeKey(modelKey, autoScope.providerId);
      const waitMs = this.getAccountSwitchCooldownRemainingMs(switchKey, retry, now, autoScope);
      if (waitMs > 0) {
        if (attemptContext) attemptContext.switchCooldownUntil = now + waitMs;
        return null;
      }
      this.startRequest(retry, modelKey, autoScope.providerId, switchKey);
      try {
        await this.ensureValidTokenForModel(retry, modelKey);
        return retry;
      } catch (error) {
        this.refundTokenBucket(retry, Date.now());
        this.finishRequest(retry, modelKey, autoScope.providerId);
        throw error;
      }
    }
    const rawFallbackState = fallbackTarget
      ? this.modelScopedFallbackState.get(fallbackTarget.fallbackKey) ?? null
      : null;
    const state = modelKey
      ? fallbackTarget
        ? this.toFallbackModelStateView(fallbackTarget.fallbackKey)
        : this.modelState.get(modelKey) ?? null
      : null;
    const useDefaultFallback =
      !fallbackTarget &&
      !(
        modelKey &&
        !state &&
        this.isQuotaAwarePolicy() &&
        this.isWeeklyResetPriorityPool(modelKey) &&
        !this.isSharedStickyPool(modelKey)
      );
    const idx =
      state?.activeAccountIndex ??
      (useDefaultFallback ? this.defaultIndex : -1);
    const current = idx >= 0 ? this.accounts[idx] : undefined;

    if (
      modelKey &&
      !fallbackTarget &&
      !state &&
      current &&
      this.isQuotaAwarePolicy() &&
      this.isRoutableForModel(current, modelKey, now, autoScope)
    ) {
      // Seed the preference on the first request as well. Without this, a
      // default account that later enters cooldown would be indistinguishable
      // from an account that was never preferred and could not be restored.
      this.modelState.set(modelKey, {
        activeAccountIndex: idx,
        stickyAccountIndex: idx,
        quotaAtRotationStart: this.getModelQuota(current, modelKey),
        requestsOnActiveAccount: 0,
      });
      this.scheduleStateSave();
    }

    const hasActiveRequests = this.accounts.some(
      (account) => account.inFlightRequests > 0,
    );
    const policy = this.config.routingPolicy || "timer-first";
    if (modelKey && policy === "tier-first" && !hasActiveRequests) {
      const preferred = this.pickBestModelAccount(modelKey, now, -1, autoScope, fallbackTarget);
      if (preferred && preferred !== current) {
        // A persisted assignment may have been selected under a previous
        // policy or before account tiers were corrected. Re-evaluate it while
        // idle so tier-first does not keep serving a lower-tier account.
        return this.rotateModelForRequest(modelKey, now, idx, autoScope, attemptContext, fallbackTarget);
      }
    }
    if (
      modelKey &&
      state &&
      current &&
      this.isQuotaAwarePolicy(policy) &&
      this.isWeeklyResetPriorityPool(modelKey) &&
      !this.isSharedStickyPool(modelKey) &&
      (current.inFlightByModel[modelKey] ?? 0) === 0 &&
      this.getModelQuota(current, modelKey) === 100 &&
      !Number.isFinite(this.getWeeklyResetAtMs(current, modelKey, now))
    ) {
      // A persisted assignment on an untouched fresh bucket (no running weekly
      // timer yet) yields to an eligible account with a running weekly timer
      // instead of burning a fresh 7d window while expiring quota goes unused.
      const probed = await this.hydrateBetterUnprobedAgyCandidates(
        modelKey,
        now,
        -1,
        autoScope,
        fallbackTarget,
      );
      const evalNow = probed ? Math.max(now, Date.now()) : now;
      const preferred = this.pickBestModelAccount(modelKey, evalNow, -1, autoScope, fallbackTarget);
      if (
        preferred &&
        preferred !== current &&
        Number.isFinite(this.getWeeklyResetAtMs(preferred, modelKey, evalNow))
      ) {
        if (rawFallbackState) {
          rawFallbackState.stickyAccountId = undefined;
        } else {
          state.stickyAccountIndex = undefined;
        }
        return this.rotateModelForRequest(modelKey, evalNow, idx, autoScope, attemptContext, fallbackTarget);
      }
    }
    if (modelKey && hasActiveRequests && policy !== "sticky-quota") {
      const leastLoaded = this.pickLeastLoadedModelAccount(modelKey, now, autoScope);
      if (leastLoaded && leastLoaded !== current) {
        return this.rotateModelForRequest(modelKey, now, idx, autoScope, attemptContext, fallbackTarget);
      }
    }

    if (modelKey && state && (!hasActiveRequests || policy === "sticky-quota")) {
      try {
        const restored = await this.restorePreferredModelAccount(
          modelKey,
          now,
          state,
          idx,
          autoScope,
          fallbackTarget,
        );
        if (restored) return restored;
      } catch (error) {
        if (!this.isCodexPoolKey(modelKey)) throw error;
        return this.rotateModelForRequest(modelKey, now, idx, autoScope, attemptContext, fallbackTarget);
      }
    }

    if (modelKey && policy === "sticky-quota") {
      const stickyTarget = this.getStickyConcurrencyTarget(modelKey, now, autoScope, fallbackTarget);
      if (stickyTarget) {
        const stickyRejection = this.getRoutingRejectionForModel(
          stickyTarget,
          modelKey,
          now,
          policy,
          false,
          autoScope,
        );
        if (
          stickyRejection &&
          (stickyRejection.reason === "account-concurrency" ||
            stickyRejection.reason === "project-concurrency")
        ) {
          return null;
        }
      }
    }

    if (current && modelKey) {
      const providerRejection = this.getRoutingRejectionForModel(
        current,
        modelKey,
        now,
        this.config.routingPolicy || "timer-first",
        false,
        autoScope,
      );
      if (providerRejection) {
        // A cooldown is expected after a provider 429 and can be hit by many
        // concurrent callers. Keep that path quiet; diagnostics already show
        // the cooldown and the generic no-route warning is deduplicated below.
        if (providerRejection.reason === "provider-ineligible") {
          const warningKey = `${modelKey}:provider-ineligible`;
          const lastLoggedAt = this.routingWarningLastLoggedAt.get(warningKey);
          if (
            lastLoggedAt === undefined ||
            now - lastLoggedAt >= AccountRotator.ROUTING_WARNING_DEDUP_MS
          ) {
            this.routingWarningLastLoggedAt.set(warningKey, now);
            this.log(
              `${current.config.label || current.config.email}: provider unavailable for model (${providerRejection.detail}), rotating`,
              "warn",
            );
          }
        }
        return this.rotateModelForRequest(modelKey, now, idx, autoScope, attemptContext, fallbackTarget);
      }
    }
    if (
      current &&
      (!modelKey
        ? this.isAvailable(current, now)
        : this.isAvailableForModel(current, modelKey, now, autoScope))
    ) {
      // Check if this account has quota for the requested model
      if (modelKey) {
        if (this.shouldRotateBeforeRequest(current, modelKey, state ?? null)) {
          this.log(
            `${current.config.label || current.config.email} [${modelKey}]: hit rotation threshold (${this.config.requestsPerRotation})`,
          );
          const rotated = await this.rotateModelForRequest(modelKey, now, idx, autoScope, attemptContext, fallbackTarget);
          if (rotated) {
            current.requestsSinceRotation = 0;
            return rotated;
          }
          this.log(
            `${current.config.label || current.config.email} [${modelKey}]: threshold reached but no replacement is available, staying on current account`,
            "warn",
          );
        }
        const quota = this.getModelQuota(current, modelKey);
        if (quota === 0) {
          this.log(
            `${current.config.label || current.config.email} [${modelKey}]: 0% quota, skipping`,
          );
          return this.rotateModelForRequest(modelKey, now, undefined, autoScope, attemptContext, fallbackTarget);
        }
        if (!this.isFreshWindowAllowed(current, modelKey)) {
          const label = current.config.label || current.config.email;
          this.log(
            this.hasTimedCandidate(modelKey, now, idx)
              ? `${label} [${modelKey}]: skipping fresh window because fresh starts are disabled and timed buckets are available`
              : `${label} [${modelKey}]: fresh window blocked by operator toggle`,
            "warn",
          );
          return this.rotateModelForRequest(modelKey, now, undefined, autoScope, attemptContext, fallbackTarget);
        }
        if ((this.config.routingPolicy || "timer-first") === "hybrid") {
          const tokenSnapshot = this.getTokenBucketSnapshot(current, now);
          if (tokenSnapshot.enabled && tokenSnapshot.tokens < 1) {
            this.log(
              `${current.config.label || current.config.email} [${modelKey}]: local token bucket is empty, rotating to another candidate`,
              "warn",
            );
            return this.rotateModelForRequest(modelKey, now, idx, autoScope, attemptContext, fallbackTarget);
          }
        }
      }
      const effectiveProviderId =
        providerId ?? (modelKey ? getProviderIdForPoolKey(modelKey) : primaryProviderId(current.config));
      const switchKey =
        fallbackTarget?.switchKey ??
        this.resolveSwitchCooldownScopeKey(modelKey, effectiveProviderId);
      const switchWaitMs = this.getAccountSwitchCooldownRemainingMs(switchKey, current, now, autoScope);
      if (switchWaitMs > 0) {
        const until = now + switchWaitMs;
        if (attemptContext) attemptContext.switchCooldownUntil = until;
        this.providerSwitchCooldownUntil.set(switchKey, until);
        if (this.requestWaiters.length > 0) this.scheduleRequestWaiterWake(until);
        const warningKey = `${modelKey ?? effectiveProviderId}:switch-cooldown`;
        const lastLoggedAt = this.routingWarningLastLoggedAt.get(warningKey);
        if (lastLoggedAt === undefined || now - lastLoggedAt >= 15_000) {
          this.routingWarningLastLoggedAt.set(warningKey, now);
          const prev = this.lastProviderActivity.get(switchKey)?.email ?? "previous account";
          this.log(
            `[${modelKey ?? effectiveProviderId}] Account switch cooldown active (${Math.ceil(switchWaitMs / 1000)}s remaining before switching from ${prev} to ${current.config.label || current.config.email})`,
            "warn",
          );
        }
        return null;
      }
      this.providerSwitchCooldownUntil.delete(switchKey);
      this.startRequest(current, modelKey ?? undefined, providerId, fallbackTarget?.switchKey);
      if (modelKey && state) {
        if (rawFallbackState) {
          rawFallbackState.requestsOnActiveAccount++;
        } else {
          state.requestsOnActiveAccount++;
          this.scheduleStateSave();
        }
      }
      try {
        await this.ensureValidTokenForModel(current, modelKey);
        this.scheduleServeQuotaRefresh(current, { force: current.lastQuotaPoll === 0 });
        return current;
      } catch (err) {
        if (modelKey && state) {
          if (rawFallbackState) {
            rawFallbackState.requestsOnActiveAccount = Math.max(
              0,
              rawFallbackState.requestsOnActiveAccount - 1,
            );
          } else {
            state.requestsOnActiveAccount = Math.max(0, state.requestsOnActiveAccount - 1);
            this.scheduleStateSave();
          }
        }
        this.refundTokenBucket(current, Date.now());
        this.finishRequest(current, modelKey ?? undefined, providerId);
        if (modelKey && this.isCodexPoolKey(modelKey)) {
          return this.rotateModelForRequest(modelKey, now, idx, autoScope, attemptContext, fallbackTarget);
        }
        throw err;
      }
    }

    // Current unavailable, or no per-model assignment yet
    if (modelKey) {
      return this.rotateModelForRequest(
        modelKey,
        now,
        fallbackTarget ? (state ? idx : this.modelState.get(modelKey)?.activeAccountIndex ?? -1) : state ? idx : -1,
        autoScope,
        attemptContext,
        fallbackTarget,
      );
    }
    const defaultAcc = await this.rotateDefault(now, true);
    return defaultAcc;
  }

  private async restorePreferredModelAccount(
    modelKey: string,
    now: number,
    state: ModelRotationState,
    activeIndex: number,
    autoScope?: AutoAccountScope,
    fallbackTarget?: { fallbackKey: string; switchKey: string } | null,
  ): Promise<AccountRuntime | null> {
    if (!this.isQuotaAwarePolicy()) return null;
    const preferredIndex = state.stickyAccountIndex;
    if (
      preferredIndex === undefined ||
      preferredIndex === activeIndex ||
      preferredIndex < 0 ||
      preferredIndex >= this.accounts.length
    ) {
      return null;
    }

    const preferred = this.accounts[preferredIndex];
    const providerId = getProviderIdForPoolKey(modelKey);
    if (
      !preferred ||
      preferred.disabled ||
      preferred.flagged ||
      Boolean(preferred.invalidProviders?.[providerId]) ||
      this.getModelQuota(preferred, modelKey) === 0
    ) {
      // A zero quota or permanent account unavailability is a hand-off for this
      // rotation cycle. The next selected account becomes the new preference.
      if (fallbackTarget) {
        const raw = this.modelScopedFallbackState.get(fallbackTarget.fallbackKey);
        if (raw) raw.stickyAccountId = undefined;
      } else {
        state.stickyAccountIndex = undefined;
        this.scheduleStateSave();
      }
      return null;
    }
    if (!this.isRoutableForModel(preferred, modelKey, now, autoScope)) return null;
    const switchKey =
      fallbackTarget?.switchKey ??
      this.resolveSwitchCooldownScopeKey(modelKey, providerId);
    if (this.getAccountSwitchCooldownRemainingMs(switchKey, preferred, now, autoScope) > 0) {
      return null;
    }

    this.log(
      `[${modelKey}] Restoring preferred account ${preferred.config.label || preferred.config.email} after temporary fallback`,
    );
    const restored = await this.activateModelAccount(
      modelKey,
      preferred,
      preferredIndex,
      true,
      fallbackTarget,
    );
    return restored;
  }

  // Rotate a specific model to the best available account.
  async rotateModel(
    modelKey: string,
    now: number = Date.now(),
    excludeIdx: number = this.modelState.get(modelKey)?.activeAccountIndex ??
      -1,
    forRequest = false,
    autoScope?: AutoAccountScope,
    attemptContext?: { switchCooldownUntil?: number },
    fallbackTarget?: { fallbackKey: string; switchKey: string } | null,
  ): Promise<AccountRuntime | null> {
    const policy = this.config.routingPolicy || "timer-first";
    let effectiveNow = now;
    const effectiveFallback =
      fallbackTarget !== undefined
        ? fallbackTarget
        : this.resolveFallbackTarget(modelKey, effectiveNow, autoScope);
    if (this.isQuotaAwarePolicy(policy) && this.isWeeklyResetPriorityPool(modelKey)) {
      const probed = await this.hydrateBetterUnprobedAgyCandidates(
        modelKey,
        effectiveNow,
        excludeIdx,
        autoScope,
        effectiveFallback,
      );
      if (probed) {
        effectiveNow = Math.max(effectiveNow, Date.now());
      }
    }
    const best =
      forRequest && !this.isQuotaAwarePolicy(policy)
        ? this.pickLeastLoadedModelAccount(modelKey, effectiveNow, autoScope)
        : this.pickBestModelAccount(modelKey, effectiveNow, excludeIdx, autoScope, effectiveFallback);

    if (best) {
      const targetProviderId = getProviderIdForPoolKey(modelKey);
      const switchKey =
        effectiveFallback?.switchKey ??
        this.resolveSwitchCooldownScopeKey(modelKey, targetProviderId);
      const switchWaitMs = this.getAccountSwitchCooldownRemainingMs(
        switchKey,
        best,
        effectiveNow,
        autoScope,
      );
      if (switchWaitMs > 0) {
        const until = effectiveNow + switchWaitMs;
        if (attemptContext) attemptContext.switchCooldownUntil = until;
        this.providerSwitchCooldownUntil.set(switchKey, until);
        if (this.requestWaiters.length > 0) this.scheduleRequestWaiterWake(until);
        const warningKey = `${modelKey}:switch-cooldown`;
        const lastLoggedAt = this.routingWarningLastLoggedAt.get(warningKey);
        if (lastLoggedAt === undefined || effectiveNow - lastLoggedAt >= 15_000) {
          this.routingWarningLastLoggedAt.set(warningKey, effectiveNow);
          const prev = this.lastProviderActivity.get(switchKey)?.email ?? "previous account";
          this.log(
            `[${modelKey}] Account switch cooldown active (${Math.ceil(switchWaitMs / 1000)}s remaining before switching from ${prev} to ${best.config.label || best.config.email})`,
            "warn",
          );
        }
        return null;
      }
      this.providerSwitchCooldownUntil.delete(switchKey);
      const previous = effectiveFallback
        ? this.toFallbackModelStateView(effectiveFallback.fallbackKey)
        : this.modelState.get(modelKey);
      let stickyAccountIndex: number | undefined;
      if (this.isQuotaAwarePolicy() && previous) {
        const preferredIndex = previous.stickyAccountIndex;
        const preferred =
          preferredIndex === undefined
            ? undefined
            : this.accounts[preferredIndex];
        const providerId = getProviderIdForPoolKey(modelKey);
        const preferredPermanentlyGone =
          !preferred ||
          preferred.disabled ||
          preferred.flagged ||
          Boolean(preferred.invalidProviders?.[providerId]) ||
          this.getModelQuota(preferred, modelKey) === 0;
        if (
          preferredIndex !== undefined &&
          !preferredPermanentlyGone &&
          (preferredIndex !== previous.activeAccountIndex ||
            !this.isAvailableForModel(preferred, modelKey, effectiveNow, autoScope))
        ) {
          // Keep the original account as the preference while a cooldown,
          // breaker, or concurrency limit forces a temporary fallback.
          stickyAccountIndex = preferredIndex;
        }
      }
      const quota = this.getModelQuota(best, modelKey);
      const timerType = this.getModelTimerType(best, modelKey);
      const scopeNote = effectiveFallback && autoScope ? ` [fallback:${autoScope.modelId}]` : "";
      this.log(
        `[${modelKey}]${scopeNote} Rotated to ${best.config.label || best.config.email} [${timerType}] (quota: ${quota >= 0 ? quota + "%" : "unknown"})`,
      );
      try {
        return await this.activateModelAccount(
          modelKey,
          best,
          stickyAccountIndex,
          forRequest,
          effectiveFallback,
        );
      } catch (error) {
        if (!this.isCodexPoolKey(modelKey)) throw error;
        // A bad Codex refresh token is provider-scoped. The failed account is
        // marked invalid by ensureValidTokenForProvider, so retry selection
        // with the next Codex account without touching Google/Ollama pools.
        return this.rotateModel(
          modelKey,
          now,
          this.accounts.indexOf(best),
          forRequest,
          autoScope,
          attemptContext,
          effectiveFallback,
        );
      }
    }

    const noCandidateProviderId = getProviderIdForPoolKey(modelKey);
    const noCandidateSwitchKey =
      effectiveFallback?.switchKey ??
      this.resolveSwitchCooldownScopeKey(modelKey, noCandidateProviderId);
    this.providerSwitchCooldownUntil.delete(noCandidateSwitchKey);

    if (
      !this.allowFreshWindowStarts &&
      this.accounts.some((account, idx) => {
        if (idx === excludeIdx) return false;
        if (!this.isAvailableForModel(account, modelKey, effectiveNow)) return false;
        if (this.getModelQuota(account, modelKey) === 0) return false;
        return this.getModelTimerType(account, modelKey) === "fresh";
      })
    ) {
      this.log(
        `[${modelKey}] Fresh windows are available but blocked by operator toggle; keeping routing on existing timed buckets only`,
        "warn",
      );
      return null;
    }

    const shortestCooldown = this.accounts.reduce<number | null>(
      (bestRemaining, account) => {
        if (account.disabled || account.flagged) return bestRemaining;
        const defaultCooldown = account.cooldownsByModel["__default__"] ?? 0;
        if (defaultCooldown <= effectiveNow) return bestRemaining;
        const remaining = defaultCooldown - effectiveNow;
        if (bestRemaining === null || remaining < bestRemaining)
          return remaining;
        return bestRemaining;
      },
      null,
    );

    if (shortestCooldown !== null) {
      this.log(
        `[${modelKey}] All accounts exhausted. Waiting ${Math.ceil(shortestCooldown / 1000)}s for cooldown`,
      );
    } else {
      const diagnostics = this.buildRoutingDiagnostics(modelKey, effectiveNow, autoScope);
      this.routingDiagnostics[modelKey] = diagnostics;
      const lastLoggedAt = this.routingWarningLastLoggedAt.get(modelKey);
      if (
        lastLoggedAt === undefined ||
        effectiveNow - lastLoggedAt >= AccountRotator.ROUTING_WARNING_DEDUP_MS
      ) {
        this.routingWarningLastLoggedAt.set(modelKey, effectiveNow);
        this.log(
          diagnostics.selectedEmail
            ? `[${modelKey}] No replacement selected for this request; pool has ${diagnostics.availableCandidates} available candidate(s)`
            : `[${modelKey}] All accounts disabled or unavailable: ${diagnostics.reason}`,
          "warn",
        );
      }
    }
    return null;
  }

  private async activateModelAccount(
    modelKey: string,
    account: AccountRuntime,
    stickyAccountIndex?: number,
    forRequest = false,
    fallbackTarget?: { fallbackKey: string; switchKey: string } | null,
  ): Promise<AccountRuntime> {
    const providerId = getProviderIdForPoolKey(modelKey);
    if (forRequest) {
      this.startRequest(account, modelKey, providerId, fallbackTarget?.switchKey);
    }
    const newIdx = this.accounts.indexOf(account);
    const quota = this.getModelQuota(account, modelKey);

    let previousActiveIndex: number | undefined;
    let rollbackState: { requestsOnActiveAccount: number } | undefined;
    let isCurrentRollbackState: () => boolean;

    if (fallbackTarget) {
      const previous = this.modelScopedFallbackState.get(fallbackTarget.fallbackKey);
      previousActiveIndex = previous
        ? this.resolveAccountIndexByIdentity(previous.activeAccountId)
        : -1;
      const effectiveStickyIdx = this.isQuotaAwarePolicy()
        ? stickyAccountIndex ?? newIdx
        : undefined;
      const stickyAcc =
        effectiveStickyIdx !== undefined && effectiveStickyIdx >= 0
          ? this.accounts[effectiveStickyIdx]
          : undefined;
      const fallbackState = {
        poolKey: modelKey,
        activeAccountId: getAccountIdentity(account),
        stickyAccountId: stickyAcc ? getAccountIdentity(stickyAcc) : undefined,
        quotaAtRotationStart: quota,
        requestsOnActiveAccount: forRequest ? 1 : 0,
      };
      this.modelScopedFallbackState.set(fallbackTarget.fallbackKey, fallbackState);
      rollbackState = fallbackState;
      isCurrentRollbackState = () =>
        this.modelScopedFallbackState.get(fallbackTarget.fallbackKey) === fallbackState;
    } else {
      previousActiveIndex = this.modelState.get(modelKey)?.activeAccountIndex;
      if (forRequest && this.isSharedStickyPool(modelKey) && newIdx !== this.defaultIndex) {
        // The shared account can no longer serve: the replacement takes over all models.
        this.log(
          `[sticky-quota] Shared account moves to ${account.config.label || account.config.email}`,
          "warn",
        );
        this.defaultIndex = newIdx;
        stickyAccountIndex = newIdx;
      }
      const state: ModelRotationState = {
        activeAccountIndex: newIdx,
        stickyAccountIndex: this.isQuotaAwarePolicy()
          ? stickyAccountIndex ?? newIdx
          : undefined,
        quotaAtRotationStart: quota,
        requestsOnActiveAccount: forRequest ? 1 : 0,
      };
      this.modelState.set(modelKey, state);
      rollbackState = state;
      isCurrentRollbackState = () => this.modelState.get(modelKey) === state;
    }

    try {
      if (!fallbackTarget) {
        await this.saveState();
      }
      await this.ensureValidTokenForModel(account, modelKey);
      if (forRequest) {
        const recentlyProbed =
          account.lastQuotaPoll > 0 &&
          Date.now() - (this.lastServeQuotaRefreshAt.get(account) ?? 0) < 10_000;
        if (!recentlyProbed) {
          const switchedOrCold = previousActiveIndex !== newIdx || account.lastQuotaPoll === 0;
          this.scheduleServeQuotaRefresh(account, {
            force: switchedOrCold,
            mode: switchedOrCold ? "full" : "quota-only",
            forceRefresh: true,
          });
        }
      }
      return account;
    } catch (err) {
      if (forRequest) {
        if (rollbackState && isCurrentRollbackState()) {
          rollbackState.requestsOnActiveAccount = Math.max(
            0,
            rollbackState.requestsOnActiveAccount - 1,
          );
        }
        this.refundTokenBucket(account, Date.now());
        this.finishRequest(account, modelKey, providerId);
      }
      throw err;
    }
  }

  // Fallback rotation when model can't be resolved
  private async rotateDefault(
    now: number = Date.now(),
    forRequest = false,
    excludeIdx = this.defaultIndex,
  ): Promise<AccountRuntime | null> {
    let best: AccountRuntime | null = null;

    for (let i = 0; i < this.accounts.length; i++) {
      if (i === excludeIdx) continue;
      const account = this.accounts[i];
      if (this.isAvailable(account, now)) {
        best = account;
        break;
      }
    }

    if (best) {
      if (forRequest) {
        this.startRequest(best);
      }
      this.defaultIndex = this.accounts.indexOf(best);
      this.log(
        `[default] Rotated to ${best.config.label || best.config.email}`,
      );
      try {
        await this.saveState();
        await this.ensureValidToken(best);
        if (forRequest) {
          this.scheduleServeQuotaRefresh(best, { force: best.lastQuotaPoll === 0 });
        }
        return best;
      } catch (err) {
        if (forRequest) {
          this.refundTokenBucket(best, Date.now());
          this.finishRequest(best);
        }
        throw err;
      }
    }

    const shortestCooldown = this.accounts.reduce<number | null>(
      (bestRemaining, account) => {
        if (account.disabled || account.flagged) return bestRemaining;
        const defaultCooldown = account.cooldownsByModel["__default__"] ?? 0;
        if (defaultCooldown <= now) return bestRemaining;
        const remaining = defaultCooldown - now;
        if (bestRemaining === null || remaining < bestRemaining)
          return remaining;
        return bestRemaining;
      },
      null,
    );

    if (shortestCooldown !== null) {
      this.log(
        `[default] All accounts exhausted. Waiting ${Math.ceil(shortestCooldown / 1000)}s for cooldown`,
      );
    } else {
      this.log("[default] All accounts disabled or unavailable");
    }
    return null;
  }

  // Force rotation for a model (called from proxy on 429 etc.)
  async rotateToNext(
    model?: string,
    failedAccount?: AccountRuntime | number | string,
    providerId?: string,
    autoScope?: AutoAccountScope,
  ): Promise<AccountRuntime | null> {
    if (this.isProtectivePauseActive(Date.now())) return null;
    autoScope ??= this.getExplicitAccessScope(model, providerId);
    const modelKey = model ? this.resolveRequestPoolKey(model, providerId) : null;
    const fallbackTarget = modelKey
      ? this.resolveFallbackTarget(modelKey, Date.now(), autoScope, providerId)
      : null;
    let excludeIdx: number;
    if (typeof failedAccount === "number") {
      excludeIdx = failedAccount;
    } else if (typeof failedAccount === "string") {
      excludeIdx = this.accounts.findIndex(
        (a) =>
          getAccountIdentity(a.config) === failedAccount ||
          a.config.email.toLowerCase() === failedAccount.toLowerCase(),
      );
    } else if (failedAccount && typeof failedAccount === "object") {
      excludeIdx = this.accounts.indexOf(failedAccount);
    } else if (modelKey && fallbackTarget) {
      excludeIdx =
        this.toFallbackModelStateView(fallbackTarget.fallbackKey)?.activeAccountIndex ??
        this.modelState.get(modelKey)?.activeAccountIndex ??
        -1;
    } else {
      excludeIdx = modelKey
        ? this.modelState.get(modelKey)?.activeAccountIndex ?? -1
        : this.defaultIndex;
    }
    return modelKey
      ? this.rotateModel(modelKey, Date.now(), excludeIdx, false, autoScope, undefined, fallbackTarget)
      : this.rotateDefault(Date.now(), false, excludeIdx);
  }

  private evaluateModelAccess(account: AccountConfig, providerId: string, model: string) {
    if (providerId === ANTIGRAVITY_AGY_PROVIDER_ID && !model.trim().toLowerCase().startsWith("agy:")) {
      const accountId = getAccountIdentity(account);
      if (agyModelCatalog.accountHasModel(accountId, model) === false) {
        return {
          eligible: false,
          plan: "unknown",
          planSource: "unknown" as const,
          reason: `model '${model}' is not available on this Antigravity AGY account`,
        };
      }
    }
    return evaluateAutoModelAccess(account, providerId, model, undefined, undefined, this.config.quotaPollIntervalMs);
  }

  private getExplicitAccessScope(model?: string, providerId?: string): AutoAccountScope | undefined {
    if (!model) return undefined;
    const provider = providerId ?? getProviderIdForPoolKey(this.resolveRequestPoolKey(model, providerId));
    if (provider === ANTIGRAVITY_AGY_PROVIDER_ID) {
      const trimmed = model.trim();
      return trimmed && !trimmed.toLowerCase().startsWith("agy:")
        ? { providerId: provider, modelId: trimmed }
        : undefined;
    }
    return provider === "openai-codex" || (provider === DEFAULT_PROVIDER && requiresAntigravityAccessPolicy(model))
      ? { providerId: provider, modelId: model } : undefined;
  }

  // Record a successful request. Returns true if rotation is needed.
  recordRequest(account: AccountRuntime, model?: string, providerId?: string): boolean {
    account.requestsSinceRotation++;
    account.totalRequests++;
    account.lastUsed = Date.now();
    account.consecutiveErrors = 0;
    if (!account.flagged) account.lastError = null;

    const modelKey = model ? this.resolveRequestPoolKey(model, providerId) : null;
    const state = modelKey ? this.modelState.get(modelKey) : null;
    const shouldRotate =
      !!modelKey &&
      !!state &&
      this.accounts[state.activeAccountIndex] === account &&
      this.shouldUseRequestCountRotation(account, modelKey) &&
      state.requestsOnActiveAccount >= this.config.requestsPerRotation;

    this.scheduleStateSave();
    this.scheduleServeQuotaRefresh(account);
    if (shouldRotate) {
      this.log(
        `${account.config.label || account.config.email} [${modelKey}]: hit rotation threshold (${state.requestsOnActiveAccount}/${this.config.requestsPerRotation})`,
      );
    }
    return shouldRotate;
  }

  // Record token usage from a completed request
  recordTokenUsage(
    model: string | undefined,
    inputTokens: number,
    outputTokens: number,
  ): void {
    const now = new Date();
    const minuteKey = now.toISOString().slice(0, 16); // "2026-04-28T12:05"
    const modelKey = model ? this.resolveObservedModelKey(model) : "unknown";

    // Upsert minute bucket
    let bucket = this.tokenBuckets.minutes.find((b) => b.period === minuteKey);
    if (!bucket) {
      bucket = {
        period: minuteKey,
        inputTokens: 0,
        outputTokens: 0,
        requests: 0,
        byModel: {},
      };
      this.tokenBuckets.minutes.push(bucket);
    }
    bucket.inputTokens += inputTokens;
    bucket.outputTokens += outputTokens;
    bucket.requests += 1;
    if (!bucket.byModel[modelKey]) {
      bucket.byModel[modelKey] = {
        inputTokens: 0,
        outputTokens: 0,
        requests: 0,
      };
    }
    bucket.byModel[modelKey].inputTokens += inputTokens;
    bucket.byModel[modelKey].outputTokens += outputTokens;
    bucket.byModel[modelKey].requests += 1;

    // Lazy consolidation
    this.consolidateTokenBuckets(now);
    this.scheduleTokenUsageSave();
  }

  recordLatency(
    model: string | undefined,
    ttfbMs: number,
    totalMs: number,
  ): void {
    const modelKey = model ? this.resolveObservedModelKey(model) : "unknown";
    let records = this.latencyRecords.get(modelKey);
    if (!records) {
      records = [];
      this.latencyRecords.set(modelKey, records);
    }
    records.push({ ttfbMs, totalMs });
    if (records.length > AccountRotator.MAX_LATENCY_RECORDS) {
      records.splice(0, records.length - AccountRotator.MAX_LATENCY_RECORDS);
    }
  }

  getLatencyStats(): Record<
    string,
    {
      ttfb: { p50: number; p95: number };
      total: { p50: number; p95: number };
      count: number;
    }
  > {
    const stats: Record<
      string,
      {
        ttfb: { p50: number; p95: number };
        total: { p50: number; p95: number };
        count: number;
      }
    > = {};
    for (const [model, records] of this.latencyRecords) {
      if (records.length === 0) continue;
      const ttfbs = records.map((r) => r.ttfbMs).sort((a, b) => a - b);
      const totals = records.map((r) => r.totalMs).sort((a, b) => a - b);
      stats[model] = {
        ttfb: {
          p50: ttfbs[Math.floor(ttfbs.length * 0.5)],
          p95: ttfbs[Math.floor(ttfbs.length * 0.95)],
        },
        total: {
          p50: totals[Math.floor(totals.length * 0.5)],
          p95: totals[Math.floor(totals.length * 0.95)],
        },
        count: records.length,
      };
    }
    return stats;
  }

  recordRequestLog(entry: {
    model: string;
    account: string;
    statusCode: number;
    ttfbMs: number;
    totalMs: number;
    inputTokens: number;
    outputTokens: number;
  }): void {
    const ollamaAccount = this.accounts.find(
      (a) =>
        hasCredential(a.config, "ollama") &&
        (a.config.email === entry.account ||
          a.config.label === entry.account),
    );
    if (ollamaAccount && entry.statusCode >= 200 && entry.statusCode < 300) {
      this.usagePredictor.recordUsage(
        ollamaAccount.config.email,
        entry.model,
        entry.inputTokens,
        entry.outputTokens,
      );
    }
    this.requestLog.unshift({
      timestamp: Date.now(),
      ...entry,
    });
    if (this.requestLog.length > AccountRotator.MAX_REQUEST_LOG) {
      this.requestLog.length = AccountRotator.MAX_REQUEST_LOG;
    }
  }

  getPredictionSummary(): Record<string, ExhaustionPrediction> {
    const result: Record<string, ExhaustionPrediction> = {};
    const now = Date.now();
    for (const account of this.accounts) {
      if (!hasCredential(account.config, "ollama")) continue;
      // The predictor is calibrated for the legacy dual-window response.
      // Current monthly usage remains routable, but has no calibrated token
      // budget yet, so do not publish a misleading forecast for it.
      const session = account.quota.find((q) => q.modelKey === "session");
      const weekly = account.quota.find((q) => q.modelKey === "weekly");
      if (
        !session ||
        !weekly ||
        !Number.isFinite(session.usageRaw) ||
        !Number.isFinite(weekly.usageRaw)
      ) {
        continue;
      }
      const model = this.getOllamaModels()[0] ?? "gpt-oss:20b";
      result[account.config.email] = this.usagePredictor.predict(
        account.config.email,
        model,
        session.usageRaw ?? 0,
        weekly.usageRaw ?? 0,
        now,
      );
    }
    return result;
  }

  private consolidateTokenBuckets(now: Date): void {
    const nowMs = now.getTime();
    const KEEP_MINUTES_MS = 12 * 3600 * 1000; // keep 12h of minutes
    // Keep 61d of hours: the dashboard's activity heatmap reads hour buckets
    // that far back (buildActivity in dashboard-live.ts).
    const KEEP_HOURS_MS = 61 * 86400 * 1000;
    // Keep 60d of days. Hours are kept longer, so today a day bucket is
    // folded into its month in the same pass that creates it.
    const KEEP_DAYS_MS = 60 * 86400 * 1000;

    // Helper: parse period string to epoch ms (approximate, enough for cutoff).
    // Keys are UTC. A bare "…T12:05" would parse as local time, so hosts
    // ahead of UTC would consolidate their minute buckets too early, and a
    // bare "…T12" is not a valid date at all, so hours would never roll up.
    const periodToMs = (p: string): number => {
      if (p.length === 16) return Date.parse(`${p}:00Z`);
      if (p.length === 13) return Date.parse(`${p}:00:00Z`);
      return Date.parse(p.length <= 7 ? `${p}-01` : p);
    };

    // Minutes older than 12h → consolidate into hours, keep rest
    const minuteCutoff = nowMs - KEEP_MINUTES_MS;
    const staleMinutes = this.tokenBuckets.minutes.filter(
      (b) => periodToMs(b.period) < minuteCutoff,
    );
    if (staleMinutes.length > 0) {
      const byHour = new Map<string, TokenBucket>();
      for (const m of staleMinutes) {
        const hKey = m.period.slice(0, 13);
        let h = byHour.get(hKey);
        if (!h) {
          h = {
            period: hKey,
            inputTokens: 0,
            outputTokens: 0,
            requests: 0,
            byModel: {},
          };
          byHour.set(hKey, h);
        }
        this.mergeBucket(h, m);
      }
      for (const [hKey, consolidated] of byHour) {
        const existing = this.tokenBuckets.hours.find((b) => b.period === hKey);
        if (existing) {
          this.mergeBucket(existing, consolidated);
        } else {
          this.tokenBuckets.hours.push(consolidated);
        }
      }
      this.tokenBuckets.minutes = this.tokenBuckets.minutes.filter(
        (b) => periodToMs(b.period) >= minuteCutoff,
      );
    }

    // Hours older than 61d → consolidate into days
    const hourCutoff = nowMs - KEEP_HOURS_MS;
    const staleHours = this.tokenBuckets.hours.filter(
      (b) => periodToMs(b.period) < hourCutoff,
    );
    if (staleHours.length > 0) {
      const byDay = new Map<string, TokenBucket>();
      for (const h of staleHours) {
        const dKey = h.period.slice(0, 10);
        let d = byDay.get(dKey);
        if (!d) {
          d = {
            period: dKey,
            inputTokens: 0,
            outputTokens: 0,
            requests: 0,
            byModel: {},
          };
          byDay.set(dKey, d);
        }
        this.mergeBucket(d, h);
      }
      for (const [dKey, consolidated] of byDay) {
        const existing = this.tokenBuckets.days.find((b) => b.period === dKey);
        if (existing) {
          this.mergeBucket(existing, consolidated);
        } else {
          this.tokenBuckets.days.push(consolidated);
        }
      }
      this.tokenBuckets.hours = this.tokenBuckets.hours.filter(
        (b) => periodToMs(b.period) >= hourCutoff,
      );
    }

    // Days older than 60d → consolidate into months
    const dayCutoff = nowMs - KEEP_DAYS_MS;
    const staleDays = this.tokenBuckets.days.filter(
      (b) => periodToMs(b.period) < dayCutoff,
    );
    if (staleDays.length > 0) {
      const byMonth = new Map<string, TokenBucket>();
      for (const d of staleDays) {
        const mKey = d.period.slice(0, 7);
        let mo = byMonth.get(mKey);
        if (!mo) {
          mo = {
            period: mKey,
            inputTokens: 0,
            outputTokens: 0,
            requests: 0,
            byModel: {},
          };
          byMonth.set(mKey, mo);
        }
        this.mergeBucket(mo, d);
      }
      for (const [mKey, consolidated] of byMonth) {
        const existing = this.tokenBuckets.months.find(
          (b) => b.period === mKey,
        );
        if (existing) {
          this.mergeBucket(existing, consolidated);
        } else {
          this.tokenBuckets.months.push(consolidated);
        }
      }
      this.tokenBuckets.days = this.tokenBuckets.days.filter(
        (b) => periodToMs(b.period) >= dayCutoff,
      );
    }
  }

  private mergeBucket(target: TokenBucket, source: TokenBucket): void {
    target.inputTokens += source.inputTokens;
    target.outputTokens += source.outputTokens;
    target.requests += source.requests;
    for (const [model, data] of Object.entries(source.byModel)) {
      if (!target.byModel[model]) {
        target.byModel[model] = {
          inputTokens: 0,
          outputTokens: 0,
          requests: 0,
        };
      }
      target.byModel[model].inputTokens += data.inputTokens;
      target.byModel[model].outputTokens += data.outputTokens;
      target.byModel[model].requests += data.requests;
    }
  }

  private getTierRank(account: AccountRuntime): number {
    const tier = account.config.tier || "unknown";
    if (tier === "ultra") return 0;
    if (tier === "pro") return 1;
    if (tier === "plus") return 2;
    if (tier === "free") return FREE_TIER_RANK;
    return 4;
  }

  private pruneExpiredCooldowns(
    account: AccountRuntime,
    now = Date.now(),
  ): boolean {
    let pruned = false;
    for (const [model, until] of Object.entries(account.cooldownsByModel)) {
      if (!Number.isFinite(until) || until <= now) {
        delete account.cooldownsByModel[model];
        pruned = true;
      }
    }
    if (account.providerCooldowns) {
      for (const [providerId, until] of Object.entries(
        account.providerCooldowns,
      )) {
        if (!Number.isFinite(until) || until <= now) {
          delete account.providerCooldowns[providerId];
          pruned = true;
        }
      }
      if (Object.keys(account.providerCooldowns).length === 0) {
        delete account.providerCooldowns;
      }
    }
    return pruned;
  }

  private refreshHealthScores(now = Date.now()): void {
    for (const account of this.accounts) {
      account.healthScore = this.getHealthScoreBreakdown(account, now).score;
    }
  }

  private getHealthScoreBreakdown(
    account: AccountRuntime,
    now = Date.now(),
  ): HealthScoreBreakdown {
    const quotaAverage =
      account.quota.length > 0
        ? account.quota.reduce(
            (sum, quota) => sum + quota.percentRemaining,
            0,
          ) / account.quota.length
        : 50;
    const errorPenalty = Math.min(0.5, account.consecutiveErrors * 0.1);
    const hasActiveCooldown = Object.values(account.cooldownsByModel).some(
      (until) => until > now,
    );
    const cooldownPenalty = hasActiveCooldown ? 0.1 : 0;
    const availabilityPenalty = account.flagged
      ? 1
      : account.disabled
        ? 0.75
        : 0;
    const score = Number(
      Math.max(
        0,
        Math.min(
          1,
          quotaAverage / 100 -
            errorPenalty -
            cooldownPenalty -
            availabilityPenalty,
        ),
      ).toFixed(4),
    );
    return {
      quotaComponent: quotaAverage / 100,
      errorPenalty,
      cooldownPenalty,
      availabilityPenalty,
      score,
    };
  }

  private async saveTokenUsage(): Promise<void> {
    try {
      await setCachedTokenUsage(this.tokenBuckets);
    } catch {
      /* best effort */
    }
  }

  /**
   * Schedule a debounced token-usage save. Same coalescing pattern as
   * scheduleStateSave: multiple calls within TOKEN_USAGE_SAVE_DEBOUNCE_MS
   * collapse into a single write. recordTokenUsage() calls this instead of
   * saveTokenUsage() to avoid blocking the event loop on every request.
   */
  scheduleTokenUsageSave(): void {
    if (this.tokenUsageSaveTimer) return;
    this.tokenUsageSaveTimer = setTimeout(() => {
      this.tokenUsageSaveTimer = null;
      void this.runScheduledTokenUsageSave();
    }, AccountRotator.TOKEN_USAGE_SAVE_DEBOUNCE_MS);
    if (this.tokenUsageSaveTimer.unref) this.tokenUsageSaveTimer.unref();
  }

  private async runScheduledTokenUsageSave(): Promise<void> {
    if (this.tokenUsageSaveInflight) {
      this.tokenUsageSavePending = true;
      return;
    }
    this.tokenUsageSaveInflight = true;
    try {
      await this.saveTokenUsage();
    } finally {
      this.tokenUsageSaveInflight = false;
      if (this.tokenUsageSavePending) {
        this.tokenUsageSavePending = false;
        this.scheduleTokenUsageSave();
      }
    }
  }

  /**
   * Force-flush any pending token-usage write. Called by SIGTERM/SIGINT in
   * index.ts to minimise data loss on shutdown.
   */
  async flushPendingTokenUsageSave(): Promise<void> {
    if (this.tokenUsageSaveTimer) {
      clearTimeout(this.tokenUsageSaveTimer);
      this.tokenUsageSaveTimer = null;
    }
    await this.saveTokenUsage();
  }

  getTokenUsage(): TokenUsageData {
    // Buckets are hierarchical rollups: minutes → hours → days → months.
    // consolidateTokenBuckets moves a bucket up a tier, it never copies it,
    // so every request lives in exactly one bucket and the tiers add up. A
    // period can be split across two tiers while its cutoff passes through
    // it; both parts count.
    const all = [
      ...this.tokenBuckets.minutes,
      ...this.tokenBuckets.hours,
      ...this.tokenBuckets.days,
      ...this.tokenBuckets.months,
    ];
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalRequests = 0;
    const modelTotals: Record<string, { input: number; output: number }> = {};
    for (const b of all) {
      totalInputTokens += b.inputTokens;
      totalOutputTokens += b.outputTokens;
      totalRequests += b.requests;
      for (const [model, data] of Object.entries(b.byModel)) {
        if (!modelTotals[model]) modelTotals[model] = { input: 0, output: 0 };
        modelTotals[model].input += data.inputTokens;
        modelTotals[model].output += data.outputTokens;
      }
    }

    // Calculate savings
    let totalUsd = 0;
    const byModel: TokenUsageData["savings"]["byModel"] = {};
    for (const [model, totals] of Object.entries(modelTotals)) {
      const pricing = getModelPricing(model);
      if (!pricing) continue;
      const inputUsd = (totals.input / 1_000_000) * pricing.inputPer1M;
      const outputUsd = (totals.output / 1_000_000) * pricing.outputPer1M;
      byModel[model] = { inputUsd, outputUsd, totalUsd: inputUsd + outputUsd };
      totalUsd += inputUsd + outputUsd;
    }

    // Build tokensByModel with raw counts
    const tokensByModel: Record<
      string,
      { input: number; output: number; requests: number }
    > = {};
    for (const [model, t] of Object.entries(modelTotals)) {
      tokensByModel[model] = { input: t.input, output: t.output, requests: 0 };
    }
    for (const b of all) {
      for (const [model, data] of Object.entries(b.byModel)) {
        if (tokensByModel[model])
          tokensByModel[model].requests += data.requests;
      }
    }

    return {
      minutes: this.tokenBuckets.minutes
        .slice()
        .sort((a, b) => a.period.localeCompare(b.period)),
      hours: this.tokenBuckets.hours
        .slice()
        .sort((a, b) => a.period.localeCompare(b.period)),
      days: this.tokenBuckets.days
        .slice()
        .sort((a, b) => a.period.localeCompare(b.period)),
      months: this.tokenBuckets.months
        .slice()
        .sort((a, b) => a.period.localeCompare(b.period)),
      totalInputTokens,
      totalOutputTokens,
      totalRequests,
      tokensByModel,
      savings: { totalUsd, byModel },
    };
  }

  /** Links a conversation to the account that serves it; the link is refreshed on each use. */
  linkConversation(fingerprint: string, account: string): void {
    const now = Date.now();
    this.conversationLinks = pruneConversationLinks(this.conversationLinks, now);
    this.conversationLinks[fingerprint] = { expiresAt: now + CONVERSATION_LINK_TTL_MS, account };
    this.scheduleStateSave();
  }

  /** Forgets a link that no longer matches the account serving the conversation. */
  clearConversationLink(fingerprint: string): void {
    if (this.conversationLinks[fingerprint]) {
      delete this.conversationLinks[fingerprint];
      this.scheduleStateSave();
    }
  }

  /** Returns the account email linked to a conversation, or null when unlinked, expired, or gone. */
  getConversationLink(fingerprint: string): string | null {
    const link = this.conversationLinks[fingerprint];
    if (!link) return null;
    if (link.expiresAt <= Date.now()) {
      delete this.conversationLinks[fingerprint];
      return null;
    }
    // A removed or renamed account can never serve the conversation again;
    // forgetting the link avoids a 24h dead end.
    if (
      !this.accounts.some(
        (account) =>
          account.config.email === link.account ||
          getAccountIdentity(account.config) === link.account,
      )
    ) {
      delete this.conversationLinks[fingerprint];
      return null;
    }
    return link.account;
  }

  // Mark an account as exhausted (429 or quota exceeded)
  markExhausted(
    account: AccountRuntime,
    model: string | undefined,
    cooldownMs: number,
    errorText?: string,
    options?: { zeroQuotaDisplay?: boolean; providerId?: string },
  ): void {
    const now = Date.now();
    const modelKey = model
      ? this.resolveAccountPoolKey(account, model, options?.providerId)
      : "__default__";
    if (model && (this.isCodexPoolKey(modelKey) || isCodexRequestModel(model))) {
      this.setProviderCooldown(account, "openai-codex", cooldownMs);
    }
    account.cooldownsByModel[modelKey] = now + cooldownMs;
    account.quotaExhaustedAt = now;
    account.consecutiveErrors = 0;
    if (!account.flagged) account.lastError = null;
    const exhaustedProviderId = options?.providerId ?? getProviderIdForPoolKey(modelKey);
    const exhaustedSwitchScope = this.resolveAccountSwitchScopeKey(
      account,
      modelKey,
      exhaustedProviderId,
      this.resolveSwitchCooldownScopeKey(modelKey, exhaustedProviderId),
      model,
      now,
    );
    this.recordProviderAccountActivity(account, exhaustedSwitchScope, now);

    // A transient rate limit still cools the account down, but it must not
    // overwrite the real quota reading: the pool is not exhausted, the request
    // was merely throttled. Keep the dashboard honest.
    const zeroQuotaDisplay = options?.zeroQuotaDisplay ?? true;

    // Keep the dashboard aligned with provider truth. The quota endpoint can
    // report an untouched 100% pool while generation has already exhausted it.
    if (modelKey !== "__default__" && cooldownMs > 0 && zeroQuotaDisplay) {
      const quotaProviders = new Set<string | undefined>([
        DEFAULT_PROVIDER,
        ANTIGRAVITY_AGY_PROVIDER_ID,
        "ollama",
        "openai-codex",
        undefined,
      ]);
      const resetIso = new Date(now + cooldownMs).toISOString();
      const timerType = modelKey === "monthly"
        ? "monthly"
        : cooldownMs < 6 * 60 * 60 * 1000
          ? "5h"
          : "7d";
      let quota = account.quota.find(
        (candidate) =>
          candidate.modelKey === modelKey &&
          quotaProviders.has(candidate.providerId),
      );
      if (!quota) {
        const inferredProvider = getProviderIdForPoolKey(modelKey);
        if (quotaProviders.has(inferredProvider)) {
          quota = {
            modelKey,
            displayName: this.formatExhaustedQuotaDisplayName(modelKey),
            providerId: inferredProvider,
            percentRemaining: 0,
            resetTime: resetIso,
            timerType,
          };
          account.quota.push(quota);
        }
      }
      if (quota) {
        quota.percentRemaining = 0;
        quota.resetTime = resetIso;
        quota.timerType = timerType;
        if (quota.windows?.length) {
          const targetWin = quota.windows.find(
            (w) =>
              (quota.timerType === "5h" && w.window === "5h") ||
              (quota.timerType === "7d" && (w.window === "weekly" || w.window === "7d")),
          ) ?? quota.windows[0];
          if (targetWin) {
            targetWin.percentRemaining = 0;
            targetWin.resetTime = resetIso;
            targetWin.active = true;
          }
          const summaryReset = resolveQuotaSummaryResetTime(quota.windows);
          if (summaryReset) {
            quota.resetTime = summaryReset;
          }
        }
      }
    } else if (!zeroQuotaDisplay) {
      this.scheduleServeQuotaRefresh(account, {
        force: true,
        mode: "quota-only",
        forceRefresh: true,
      });
    }

    const errorDetail = errorText ? ` | ${errorText}` : "";
    this.log(
      `${account.config.label || account.config.email} [${modelKey}]: EXHAUSTED, cooldown ${Math.ceil(cooldownMs / 1000)}s${errorDetail}`,
      "warn",
    );
    this.scheduleStateSave();
  }

  recordProvider429(
    account: AccountRuntime,
    model: string | undefined,
    cooldownMs: number,
    providerResourceExhausted = false,
    providerId?: string,
  ): void {
    const now = Date.now();
    const poolKey = model ? this.resolveAccountPoolKey(account, model, providerId) : null;
    if (model && (isCodexRequestModel(model) || (poolKey && this.isCodexPoolKey(poolKey)))) {
      this.setProviderCooldown(account, "openai-codex", cooldownMs);
      return;
    }
    const isAccountScopedProvider =
      providerResourceExhausted ||
      (poolKey &&
        (poolKey.startsWith("opencode-zen") ||
          getProviderIdForPoolKey(poolKey) === "ollama"));

    if (isAccountScopedProvider) {
      // Account-level daily/weekly quota exhaustion or per-key rate limit is not a model outage:
      // the account already gets an individual cooldown from markExhausted,
      // so it must not arm the project or model circuit breaker and block
      // healthy accounts that still have quota.
      return;
    }
    const modelKey = model
      ? this.resolveAccountPoolKey(account, model, providerId)
      : "__default__";
    const windowMs =
      this.config.projectCircuitBreakerWindowMs ?? 10 * 60 * 1000;
    const threshold = this.config.projectCircuitBreaker429Threshold ?? 3;
    const breakerCooldownMs =
      this.config.projectCircuitBreakerCooldownMs ?? 60 * 60 * 1000;
    const projectId = this.getProjectIdForModel(account, modelKey);
    this.provider429Events = this.provider429Events
      .filter((event) => now - event.ts <= windowMs)
      .concat({ ts: now, projectId, modelKey, account: account.config.email });
    const uniqueAccounts = new Set(
      this.provider429Events
        .filter(
          (event) =>
            event.projectId === projectId && event.modelKey === modelKey,
        )
        .map((event) => event.account),
    );
    const modelUniqueAccounts = new Set(
      this.provider429Events
        .filter((event) => event.modelKey === modelKey)
        .map((event) => event.account),
    );
    if (projectId && uniqueAccounts.size >= threshold) {
      const until = now + Math.max(cooldownMs, breakerCooldownMs);
      this.projectModelBreakers[projectModelKey(projectId, modelKey)] = until;
      this.log(
        `[${modelKey}] Project circuit breaker active for projectId=${projectId} after ${uniqueAccounts.size} accounts hit 429; cooldown ${Math.ceil((until - now) / 1000)}s`,
        "warn",
      );
    }
    const modelThreshold =
      this.config.modelCircuitBreaker429Threshold ?? threshold;
    if (modelUniqueAccounts.size >= modelThreshold) {
      const until =
        now +
        Math.max(
          cooldownMs,
          this.config.modelCircuitBreakerCooldownMs ?? 6 * 60 * 60 * 1000,
        );
      this.modelBreakers[modelKey] = until;
      this.log(
        `[${modelKey}] Model circuit breaker active after ${modelUniqueAccounts.size} unique accounts hit provider 429; cooldown ${Math.ceil((until - now) / 1000)}s`,
        "warn",
      );
    }
    void this.saveState();
  }

  recordUpstreamAttempt(account: AccountRuntime): void {
    const now = Date.now();
    this.rollDailySafetyIfNeeded(now);
    this.getAccountDailyCount(account, now);
    account.dailyRequestCount++;
    const projectId = this.getAccountProjectId(account);
    if (projectId) {
      this.projectRequests[projectId] = (this.projectRequests[projectId] ?? 0) + 1;
    }
    this.scheduleStateSave();
  }

  getSafetyJitterMs(account: AccountRuntime): number {
    const now = Date.now();
    const accountSlow =
      this.getAccountDailyCount(account, now) >=
      (this.config.dailyAccountSlowRequests ?? 250);
    const projectId = this.getAccountProjectId(account);
    const projectSlow = projectId
      ? this.getProjectDailyCount(projectId, now) >=
        (this.config.dailyProjectSlowRequests ?? 900)
      : false;
    if (!accountSlow && !projectSlow) return 0;
    const min = this.config.slowModeJitterMinMs ?? 8_000;
    const max = Math.max(min, this.config.slowModeJitterMaxMs ?? 25_000);
    return Math.floor(min + Math.random() * (max - min + 1));
  }

  getGlobalDelayMs(): number {
    return this.config.globalRequestDelayMs ?? 0;
  }

  getAccountSwitchCooldownMs(): number {
    if (this.config.accountSwitchCooldownMs !== undefined) {
      return Math.max(0, Math.floor(this.config.accountSwitchCooldownMs));
    }
    const envRaw =
      process.env.TUXEVIL_ROTATOR_ACCOUNT_SWITCH_COOLDOWN_MS ??
      process.env.ACCOUNT_SWITCH_COOLDOWN_MS;
    if (envRaw !== undefined && envRaw.trim() !== "") {
      const parsed = Number(envRaw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.floor(parsed);
      }
    }
    return 0;
  }

  private resolveAccountIndexByIdentity(accountId?: string): number {
    if (!accountId) return -1;
    return this.accounts.findIndex((acc) => getAccountIdentity(acc) === accountId);
  }

  private resolveModelFallbackStateKey(
    modelKey: string,
    autoScope?: AutoAccountScope,
  ): string | null {
    if (!modelKey || !autoScope?.modelId) return null;
    return `${modelKey}::${autoScope.providerId}::${autoScope.modelId}`;
  }

  private resolveModelFallbackSwitchKey(
    modelKey: string,
    providerId: string,
    autoScope: AutoAccountScope,
  ): string {
    return `${this.resolveSwitchCooldownScopeKey(modelKey, providerId)}::model:${autoScope.modelId}`;
  }

  private toFallbackModelStateView(fallbackKey: string): ModelRotationState | null {
    const raw = this.modelScopedFallbackState.get(fallbackKey);
    if (!raw) return null;
    const activeIdx = this.resolveAccountIndexByIdentity(raw.activeAccountId);
    if (activeIdx < 0) {
      this.modelScopedFallbackState.delete(fallbackKey);
      return null;
    }
    const stickyIdx = raw.stickyAccountId
      ? this.resolveAccountIndexByIdentity(raw.stickyAccountId)
      : -1;
    return {
      activeAccountIndex: activeIdx,
      stickyAccountIndex: stickyIdx >= 0 ? stickyIdx : undefined,
      quotaAtRotationStart: raw.quotaAtRotationStart,
      requestsOnActiveAccount: raw.requestsOnActiveAccount,
    };
  }

  private resolveFallbackTarget(
    modelKey: string | null | undefined,
    now: number,
    autoScope?: AutoAccountScope,
    providerId?: string,
  ): { fallbackKey: string; switchKey: string } | null {
    if (!modelKey || !autoScope || this.isSharedStickyPool(modelKey)) return null;
    const fallbackKey = this.resolveModelFallbackStateKey(modelKey, autoScope);
    if (!fallbackKey) return null;
    const state = this.modelState.get(modelKey);
    if (!state) {
      this.modelScopedFallbackState.delete(fallbackKey);
      return null;
    }
    const primary = this.accounts[state.activeAccountIndex];
    if (!primary) {
      this.modelScopedFallbackState.delete(fallbackKey);
      return null;
    }
    if (
      this.evaluateModelAccess(primary.config, autoScope.providerId, autoScope.modelId).eligible
    ) {
      // Primary account supports this model: clear stale fallback so routing unifies cleanly.
      this.modelScopedFallbackState.delete(fallbackKey);
      return null;
    }
    const targetProviderId = providerId ?? getProviderIdForPoolKey(modelKey);
    const switchKey = this.resolveModelFallbackSwitchKey(modelKey, targetProviderId, autoScope);
    const primaryPermanentlyGone =
      primary.disabled ||
      primary.flagged ||
      Boolean(primary.invalidProviders?.[targetProviderId]) ||
      this.isProviderOffForAccount(primary, targetProviderId) ||
      this.getModelQuota(primary, modelKey) === 0;
    if (primaryPermanentlyGone) {
      const cooldownMs = this.getAccountSwitchCooldownMs();
      const baseSwitchKey = this.resolveSwitchCooldownScopeKey(modelKey, targetProviderId);
      const lastBase = this.lastProviderActivity.get(baseSwitchKey);
      const hasPendingBaseCooldown =
        cooldownMs > 0 &&
        lastBase !== undefined &&
        lastBase.accountId === getAccountIdentity(primary) &&
        lastBase.at + cooldownMs > now;
      const lastFallback = this.lastProviderActivity.get(switchKey);
      const hasPendingFallbackCooldown =
        cooldownMs > 0 &&
        this.modelScopedFallbackState.has(fallbackKey) &&
        lastFallback !== undefined &&
        lastFallback.at + cooldownMs > now;
      if (!hasPendingBaseCooldown && !hasPendingFallbackCooldown) {
        this.modelScopedFallbackState.delete(fallbackKey);
        return null;
      }
    }
    return { fallbackKey, switchKey };
  }

  private resolveAccountSwitchScopeKey(
    account: AccountRuntime,
    modelKey: string,
    providerId: string,
    defaultSwitchKey: string,
    rawModel?: string,
    now = Date.now(),
  ): string {
    if (rawModel && rawModel !== modelKey) {
      const explicitScope = this.getExplicitAccessScope(rawModel, providerId);
      const fallbackTarget = this.resolveFallbackTarget(modelKey, now, explicitScope, providerId);
      if (fallbackTarget) {
        return fallbackTarget.switchKey;
      }
    }
    const primaryIdx = this.modelState.get(modelKey)?.activeAccountIndex;
    if (primaryIdx !== undefined && this.accounts[primaryIdx] !== account) {
      const leaseKey = `${getAccountIdentity(account)}::${modelKey}::${providerId}`;
      const activeScopes = this.activeSwitchScopesByLease.get(leaseKey);
      if (activeScopes && activeScopes.length > 0) {
        return activeScopes[activeScopes.length - 1];
      }
      const recentScope = this.lastSwitchScopeByAccountPool.get(`${getAccountIdentity(account)}::${modelKey}`);
      if (recentScope) {
        return recentScope;
      }
    }
    return defaultSwitchKey;
  }

  private resolveSwitchCooldownScopeKey(
    modelKey: string | null | undefined,
    providerId: string,
  ): string {
    if (
      modelKey &&
      modelKey !== "__default__" &&
      this.isWeeklyResetPriorityPool(modelKey) &&
      !this.isSharedStickyPool(modelKey)
    ) {
      return modelKey;
    }
    return providerId;
  }

  private recordProviderAccountActivity(
    account: AccountRuntime,
    scopeKey: string,
    now = Date.now(),
  ): void {
    if (!scopeKey) return;
    this.lastProviderActivity.set(scopeKey, {
      accountId: getAccountIdentity(account),
      email: account.config.email,
      at: now,
    });
  }

  private getAccountSwitchCooldownRemainingMs(
    scopeKey: string,
    candidate: AccountRuntime,
    now = Date.now(),
    autoScope?: AutoAccountScope,
  ): number {
    const cooldownMs = this.getAccountSwitchCooldownMs();
    if (cooldownMs <= 0) return 0;
    const last = this.lastProviderActivity.get(scopeKey);
    if (!last || last.accountId === getAccountIdentity(candidate)) return 0;
    if (autoScope) {
      const lastAccount = this.accounts[this.resolveAccountIndexByIdentity(last.accountId)];
      if (
        lastAccount &&
        !this.evaluateModelAccess(lastAccount.config, autoScope.providerId, autoScope.modelId).eligible
      ) {
        return 0;
      }
    }
    return Math.max(0, last.at + cooldownMs - now);
  }

  markAccountModelUnavailable(
    account: AccountRuntime,
    providerId: string,
    model: string,
  ): void {
    if (providerId === ANTIGRAVITY_AGY_PROVIDER_ID) {
      agyModelCatalog.markAccountModelMissing(getAccountIdentity(account), model);
    }
    this.log(
      `[${account.config.label || account.config.email}] Model '${model}' not available on this ${providerId} account; excluding from routing for this model`,
      "warn",
    );
    this.scheduleStateSave();
    this.requestWaiterDrain();
  }

  hasPendingSwitchCooldown(
    model?: string,
    providerId?: string,
    now = Date.now(),
    autoScope?: AutoAccountScope,
  ): boolean {
    const modelKey = model ? this.resolveRequestPoolKey(model, providerId) : null;
    const targetProviderId =
      providerId ?? (modelKey ? getProviderIdForPoolKey(modelKey) : DEFAULT_PROVIDER);
    const effectiveScope = autoScope ?? this.getExplicitAccessScope(model, targetProviderId);
    const fallbackTarget = modelKey
      ? this.resolveFallbackTarget(modelKey, now, effectiveScope, targetProviderId)
      : null;
    const switchKey =
      fallbackTarget?.switchKey ??
      this.resolveSwitchCooldownScopeKey(modelKey, targetProviderId);
    const until = this.providerSwitchCooldownUntil.get(switchKey) ?? 0;
    const remaining = until - now;
    return remaining > 0 && remaining <= AccountRotator.MAX_SWITCH_COOLDOWN_QUEUE_WAIT_MS;
  }

  markError(account: AccountRuntime, error: string): void {
    if (account.flagged) return;
    account.lastError = error;
    account.consecutiveErrors++;
    if (account.consecutiveErrors >= 5) {
      account.disabled = true;
      this.reconcileDynamicCatalog();
      this.log(
        `${account.config.email}: DISABLED after ${account.consecutiveErrors} consecutive errors`,
        "error",
      );
    }
    this.scheduleStateSave();
  }

  async enableAccount(email: string): Promise<boolean> {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) return false;
    if (account.flagged) {
      this.log(
        `${email}: refused re-enable because account is flagged; resolve the provider block first`,
        "warn",
      );
      return false;
    }
    account.disabled = false;
    account.flagged = false;
    delete account.flaggedAt;
    account.consecutiveErrors = 0;
    account.lastError = null;
    account.cooldownsByModel = {};
    this.reconcileDynamicCatalog();
    await this.saveState();
    this.log(`${email}: re-enabled`);
    this.requestWaiterDrain();
    return true;
  }

  async disableAccount(email: string): Promise<boolean> {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) return false;
    account.disabled = true;
    if (!account.flagged) account.lastError = "Disabled by operator";
    this.reconcileDynamicCatalog();
    await this.saveState();
    this.log(`${email}: disabled by operator`, "warn");
    return true;
  }

  async quarantineAccount(
    email: string,
    reason = "Quarantined by operator",
  ): Promise<boolean> {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) return false;
    const wasFlagged = account.flagged;
    account.flagged = true;
    if (!wasFlagged || !account.flaggedAt) account.flaggedAt = Date.now();
    if (!account.lastError?.startsWith(ANTIGRAVITY_QUARANTINE_PREFIX)) {
      account.lastError = reason;
    }
    this.reconcileDynamicCatalog();
    await this.saveState();
    this.log(`${email}: quarantined by operator`, "warn");
    return true;
  }

  /** True when a provider-triggered quarantine blocks this provider. */
  isProviderQuarantined(account: AccountRuntime, providerId: string): boolean {
    return Boolean(account.quarantinedProviders?.[providerId]);
  }

  /**
   * Materialize a provider quarantine into the routing block used everywhere
   * (`invalidProviders` + cleared token). The persistent record lives in
   * `quarantinedProviders`; this keeps every existing provider-scoped
   * eligibility check working without touching sibling providers.
   */
  private applyProviderQuarantineBlock(
    account: AccountRuntime,
    providerId: string,
    invalidateWorker = true,
  ): void {
    const quarantine = account.quarantinedProviders?.[providerId];
    if (!quarantine) return;
    account.invalidProviders ??= {};
    account.invalidProviders[providerId] = quarantine.reason;
    account.providerTokens ??= {};
    account.providerTokens[providerId] = { accessToken: null, tokenExpires: 0 };
    if (invalidateWorker && providerId === ANTIGRAVITY_AGY_PROVIDER_ID) {
      getAgyLanguageServerManager().invalidateAccountWorker(account, quarantine.reason);
    }
  }

  /** An Antigravity sanction covers both Antigravity frontends on the account. */
  private expandAntigravityQuarantineToFamily(account: AccountRuntime): void {
    const existing = ANTIGRAVITY_FAMILY_PROVIDERS
      .map((pid) => account.quarantinedProviders?.[pid])
      .find(Boolean);
    if (!existing) return;
    for (const pid of ANTIGRAVITY_FAMILY_PROVIDERS) {
      if (!account.quarantinedProviders?.[pid] && hasCredential(account.config, pid)) {
        (account.quarantinedProviders ??= {})[pid] = { ...existing };
      }
    }
  }

  /**
   * Takes only the flagging Antigravity service out of rotation after an
   * explicit ToS sanction. Sibling providers on the same account (Codex,
   * Ollama, …) keep serving — the account itself is not flagged.
   */
  async quarantineAccountAfterForbidden(
    account: AccountRuntime,
    sanction: AntigravitySanction,
    providerId?: string,
  ): Promise<void> {
    const entry: ProviderQuarantine = {
      reason: antigravityQuarantineReason(sanction.operation),
      quarantinedAt: Date.now(),
      sanction,
    };
    const targets = ANTIGRAVITY_FAMILY_PROVIDERS.filter((pid) => hasCredential(account.config, pid));
    if (providerId && ANTIGRAVITY_FAMILY_PROVIDERS.includes(providerId) && !targets.includes(providerId)) {
      targets.push(providerId);
    }
    if (targets.length === 0) targets.push(DEFAULT_PROVIDER);
    account.quarantinedProviders ??= {};
    const newlyTargets: string[] = [];
    for (const pid of targets) {
      if (!account.quarantinedProviders[pid]) {
        account.quarantinedProviders[pid] = entry;
        newlyTargets.push(pid);
      }
    }
    for (const pid of targets) this.applyProviderQuarantineBlock(account, pid);
    this.recordProviderAccountActivity(account, primaryProviderId(account.config));
    if (hasCredential(account.config, ANTIGRAVITY_AGY_PROVIDER_ID)) {
      this.recordProviderAccountActivity(account, AGY_QUOTA_POOL_CLAUDE);
      this.recordProviderAccountActivity(account, AGY_QUOTA_POOL_GEMINI);
    }
    this.reconcileDynamicCatalog();
    this.requestWaiterDrain();
    const { httpStatus, operation, googleStatus, googleReason } = sanction;
    if (newlyTargets.length > 0) {
      this.log(`${account.config.email}: ${newlyTargets.join("+")} quarantined after ${httpStatus} operation=${operation}${googleStatus ? ` googleStatus=${googleStatus}` : ""}${googleReason ? ` googleReason=${googleReason}` : ""} (sibling providers unaffected)`, "warn");
    }
    await this.flushPendingStateSave();
  }

  async restoreAccount(email: string): Promise<boolean> {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) return false;
    account.disabled = false;
    account.flagged = false;
    delete account.flaggedAt;
    account.consecutiveErrors = 0;
    account.lastError = null;
    for (const providerId of Object.keys(account.quarantinedProviders ?? {})) {
      if (account.invalidProviders) {
        delete account.invalidProviders[providerId];
        if (Object.keys(account.invalidProviders).length === 0) {
          delete account.invalidProviders;
        }
      }
    }
    delete account.quarantinedProviders;
    this.reconcileDynamicCatalog();
    await this.saveState();
    this.log(`${email}: restored by operator`, "warn");
    this.requestWaiterDrain();
    return true;
  }

  async refreshAccountQuota(email: string): Promise<{
    ok: boolean;
    email: string;
    quota?: ModelQuota[];
    error?: string;
  }> {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) {
      return { ok: false, email, error: "Account not found" };
    }
    if (account.flagged) {
      return { ok: false, email: account.config.email, error: "Account is quarantined" };
    }
    if (account.disabled) {
      return { ok: false, email: account.config.email, error: "Account is disabled" };
    }
    const refreshed = await this.pollAccountQuota(account, {
      skipAgy: false,
      forceCooldownSync: true,
      agyRefreshMode: "full",
      forceRefresh: true,
    });
    this.reconcileExpiredQuotaWindows(account, Date.now());
    await this.saveState();
    this.requestWaiterDrain();
    if (!refreshed) {
      const invalidReason = Object.values(account.invalidProviders ?? {}).find(
        (reason) => Boolean(reason?.trim()),
      );
      const error = account.flagged
        ? account.lastError || "Account was quarantined by provider"
        : invalidReason || account.lastError || "Could not refresh quota from provider";
      return {
        ok: false,
        email: account.config.email,
        quota: account.quota,
        error,
      };
    }
    return {
      ok: true,
      email: account.config.email,
      quota: account.quota,
    };
  }

  async updateAccountMetadata(
    email: string,
    patch: Partial<AccountConfig>,
  ): Promise<boolean> {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) return false;
    account.config = { ...account.config, ...patch };
    const existing = this.config.accounts.find(
      (entry) => entry.email === email,
    );
    if (existing) Object.assign(existing, patch);
    this.reconcileDynamicCatalog();
    await saveAccountsConfig(this.config);
    await this.saveState();
    this.log(`${email}: metadata updated by operator`, "warn");
    return true;
  }

  async setAllowFreshWindowStarts(enabled: boolean): Promise<boolean> {
    if (this.allowFreshWindowStarts === enabled) return false;
    this.allowFreshWindowStarts = enabled;
    await this.saveState();
    this.log(
      enabled
        ? "Operator enabled fresh window starts; the rotator may seed new timer windows again"
        : "Operator disabled fresh window starts; the rotator will only use buckets whose timers are already running",
      "warn",
    );
    this.requestWaiterDrain();
    return true;
  }

  async setAccountAllowFreshWindowStartsOverride(
    email: string,
    enabled: boolean,
  ): Promise<boolean> {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) return false;
    if (account.allowFreshWindowStartsOverride === enabled) return true;
    account.allowFreshWindowStartsOverride = enabled;
    await this.saveState();
    this.log(
      enabled
        ? `${email}: operator override enabled fresh window starts for this account`
        : `${email}: operator override cleared; this account now follows the global fresh-window policy`,
      "warn",
    );
    this.requestWaiterDrain();
    return true;
  }

  // ── Models page ─────────────────────────────────────────────────────────

  /** Every provider's models, in provider order, with whether each is served. */
  getModelCatalog(): CatalogModel[] {
    return listCatalogModels(this);
  }

  async setProviderEnabled(providerId: string, enabled: boolean): Promise<boolean> {
    if (!isKnownProvider(providerId)) return false;
    if (await this.updateModelSettings(setProviderTurnedOff(this.config, providerId, !enabled))) {
      this.log(
        `Operator turned ${getProviderAdapter(providerId).displayName} ${enabled ? "on" : "off"}`,
        "warn",
      );
    }
    return true;
  }

  async setProviderOrder(order: string[]): Promise<boolean> {
    if (!order.every(isKnownProvider)) return false;
    const next = resolveProviderOrder(order);
    if (await this.updateModelSettings({ providerOrder: next })) {
      this.log(`Operator set the provider order: ${next.join(", ")}`);
    }
    return true;
  }

  /** Keys are "<provider>/<model>". */
  async setModelsEnabled(keys: string[], enabled: boolean): Promise<boolean> {
    if (keys.length === 0 || !keys.every((key) => parseModelKey(key))) return false;
    if (await this.updateModelSettings(setModelsTurnedOff(this.config, keys, !enabled))) {
      this.log(`Operator turned ${enabled ? "on" : "off"} ${keys.join(", ")}`, "warn");
    }
    return true;
  }

  async setAutoEnableNewModels(enabled: boolean): Promise<void> {
    // The review snapshot records what providers list now; load the live
    // lists first so a provider whose list has not loaded is not held back.
    if (!enabled && this.config.autoEnableNewModels !== false) {
      await this.refreshModelCatalogs();
    }
    if (await this.updateModelSettings(autoEnablePatch(this, enabled))) {
      this.log(
        enabled
          ? "Operator set new models to turn on automatically"
          : "Operator set new models to stay off until reviewed",
      );
    }
  }

  /** Exact identity target; a legacy email is accepted only if it names one account. */
  async setAccountProviderEnabled(
    accountId: string,
    providerId: string,
    enabled: boolean,
  ): Promise<boolean> {
    let matches = this.accounts.filter((a) => getAccountIdentity(a) === accountId);
    if (matches.length === 0) matches = this.accounts.filter((a) => a.config.email === accountId);
    if (matches.length !== 1) return false;
    const account = matches[0];
    if (!hasCredential(account.config, providerId)) return false;
    const current = account.disabledProviders ?? [];
    if (current.includes(providerId) === !enabled) return true;
    const rest = current.filter((id) => id !== providerId);
    const next = enabled ? rest : [...rest, providerId];
    account.disabledProviders = next.length > 0 ? next : undefined;
    await this.saveState();
    this.log(
      `${account.config.email}: operator turned ${getProviderAdapter(providerId).displayName} ${enabled ? "on" : "off"} for this account`,
      "warn",
    );
    this.requestWaiterDrain();
    return true;
  }

  /**
   * Create (`previousAlias` null), replace or rename an effort route from a
   * dashboard request body. Saved routes apply to new requests right away.
   */
  async saveEffortRoute(previousAlias: string | null, body: unknown): Promise<EffortRoutePlan> {
    const plan = planEffortRouteSave(this, previousAlias, body);
    if (plan.ok && (await this.updateModelSettings(plan.patch))) {
      applyConfigOverrides(this.config);
      this.log(
        previousAlias === null
          ? `Operator created effort model ${plan.alias}`
          : `Operator updated effort model ${previousAlias}${previousAlias === plan.alias ? "" : ` as ${plan.alias}`}`,
        "warn",
      );
    }
    return plan;
  }

  async deleteEffortRoute(alias: string): Promise<EffortRoutePlan> {
    const plan = planEffortRouteDelete(this.config, alias);
    if (plan.ok && (await this.updateModelSettings(plan.patch))) {
      applyConfigOverrides(this.config);
      this.log(`Operator deleted effort model ${plan.alias}`, "warn");
    }
    return plan;
  }

  /** Re-read the Ollama, Codex, OpenCode Zen and Antigravity AGY model lists now instead of on the next poll. */
  async refreshModelCatalogs(): Promise<void> {
    this.lastOllamaCatalogFetch = 0;
    await Promise.all([
      this.refreshOllamaCatalogOnce(),
      this.primeCodexCatalog(),
      this.primeOpenCodeZenCatalog(),
      this.primeAgyCatalog(),
    ]);
  }

  /** Applies a settings patch; returns false (and saves nothing) when nothing changes. */
  private async updateModelSettings(patch: Partial<Config>): Promise<boolean> {
    const changed = (Object.keys(patch) as Array<keyof Config>).some(
      (key) => JSON.stringify(patch[key]) !== JSON.stringify(this.config[key]),
    );
    if (!changed) return false;
    this.config = { ...this.config, ...patch };
    await saveAccountsConfig(this.config);
    this.requestWaiterDrain();
    return true;
  }

  async setAutoWarmup(enabled: boolean): Promise<boolean> {
    if (this.autoWarmupEnabled === enabled) return false;
    this.autoWarmupEnabled = enabled;
    await this.saveState();
    this.log(
      enabled
        ? "Operator enabled auto-warmup; accounts with fresh-window override will automatically receive minimal kickstart requests on each quota poll"
        : "Operator disabled auto-warmup; no automatic kickstart requests will be sent",
      "warn",
    );
    return true;
  }

  async clearModelBreaker(modelKey: string): Promise<boolean> {
    const now = Date.now();
    const hasModelBreaker = (this.modelBreakers[modelKey] ?? 0) > now;
    const hadAny = hasModelBreaker;
    delete this.modelBreakers[modelKey];
    // Also clear all project-level breakers for this model
    for (const key of Object.keys(this.projectModelBreakers)) {
      if (key.endsWith(`:${modelKey}`)) {
        delete this.projectModelBreakers[key];
      }
    }
    // Clear the 429 event window so the breaker doesn't immediately re-fire
    this.provider429Events = this.provider429Events.filter(
      (e) => e.modelKey !== modelKey,
    );
    await this.saveState();
    this.log(`[${modelKey}] Operator manually cleared circuit breaker`, "warn");
    this.requestWaiterDrain();
    return hadAny;
  }

  async clearAllBreakers(): Promise<number> {
    const count =
      Object.keys(this.modelBreakers).length +
      Object.keys(this.projectModelBreakers).length;
    this.modelBreakers = {};
    this.projectModelBreakers = {};
    this.provider429Events = [];
    await this.saveState();
    this.log(
      `Operator cleared all circuit breakers (${count} entries)`,
      "warn",
    );
    this.requestWaiterDrain();
    return count;
  }

  clearInFlightRequests(email: string, modelKey?: string): boolean {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) return false;
    if (modelKey) {
      const previous = account.inFlightByModel[modelKey] ?? 0;
      account.inFlightByModel[modelKey] = 0;
      this.recalculateInFlightRequests(account);
      this.log(
        `${email}: operator cleared ${previous} in-flight request(s) for ${modelKey}`,
        "warn",
      );
      this.requestWaiterDrain();
      return true;
    }
    const previous = account.inFlightRequests;
    account.inFlightRequests = 0;
    account.inFlightByModel = {};
    this.log(
      `${email}: operator cleared ${previous} in-flight request(s)`,
      "warn",
    );
    this.requestWaiterDrain();
    return true;
  }

  async ensureValidToken(account: AccountRuntime, providerId?: string): Promise<void> {
    if (providerId) {
      await this.ensureValidTokenForProvider(account, providerId);
      return;
    }
    const adapter = getProviderForAccount(account.config);
    try {
      await this.ensureValidTokenForProvider(account, adapter.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Provider-scoped invalidation: token refresh failures only affect the
      // provider whose token could not be refreshed, not the whole account.
      const reason = msg.startsWith("Token refresh failed") || msg.startsWith("Token refresh error:")
        ? msg
        : `Token refresh error: ${msg}`;
      this.markProviderInvalid(account, adapter.id, reason);
      throw msg === reason ? err : new Error(reason, { cause: err });
    }
  }

  async ensureProviderSession(
    account: AccountRuntime,
    providerId: string,
    signal?: AbortSignal,
    options?: { force?: boolean },
  ): Promise<void> {
    if (account.disabled || account.flagged || account.quarantinedProviders?.[providerId]) return;
    if (this.quotaPollingStopped && !options?.force) return;
    const adapter = getProviderAdapter(providerId);
    if (!adapter.prepareSession) return;
    try {
      await adapter.prepareSession(account, {
        signal,
        log: (message) => this.log(message),
        quarantineAccountAfterForbidden: (acc, sanction) =>
          this.quarantineAccountAfterForbidden(acc, sanction, providerId),
      });
    } catch {
      // Non-fatal: generation proceeds unless the session check itself flagged the account.
    }
  }

  async ensureValidTokenForProvider(
    account: AccountRuntime,
    providerId: string,
  ): Promise<void> {
    const startGen = getCredentialGeneration(account, providerId);
    const flightKey = `${providerId}:${startGen}`;

    let providerMap = this.inFlightRefreshes.get(account);
    if (!providerMap) {
      providerMap = new Map();
      this.inFlightRefreshes.set(account, providerMap);
    }
    const existing = providerMap.get(flightKey);
    if (existing) {
      await existing;
      const currentGen = getCredentialGeneration(account, providerId);
      if (currentGen === startGen) {
        return;
      }
      return this.ensureValidTokenForProvider(account, providerId);
    }

    const refreshPromise = (async () => {
      const adapter = getProviderAdapter(providerId);
      const snapshotAccount: AccountRuntime = {
        ...account,
        config: {
          ...account.config,
          credentials: (account.config.credentials ?? []).map((c) => ({ ...c })),
        },
        providerTokens: account.providerTokens
          ? { ...account.providerTokens }
          : {},
      };

      try {
        await adapter.ensureValidToken(snapshotAccount);
      } catch (error) {
        const currentGen = getCredentialGeneration(account, providerId);
        if (currentGen !== startGen) {
          return;
        }
        if (
          providerId === "openai-codex" &&
          (error instanceof CodexOAuthError ||
            (typeof error === "object" &&
              error !== null &&
              (error as { reloginRequired?: unknown }).reloginRequired === true))
        ) {
          const reason =
            error instanceof Error
              ? error.message
              : "Codex credential requires re-authentication";
          this.markProviderInvalid(account, providerId, reason);
        }
        throw error;
      }

      const currentGen = getCredentialGeneration(account, providerId);
      if (currentGen !== startGen) {
        return;
      }

      // Publish ONLY the state owned by providerId
      if (providerId === "google-antigravity" || providerId === DEFAULT_PROVIDER) {
        account.accessToken = snapshotAccount.accessToken;
        account.tokenExpires = snapshotAccount.tokenExpires;
        if (snapshotAccount.tokenScopes !== undefined) {
          account.tokenScopes = snapshotAccount.tokenScopes;
        }
        if (snapshotAccount.config.refreshToken !== undefined) {
          account.config.refreshToken = snapshotAccount.config.refreshToken;
        }
      } else {
        if (snapshotAccount.providerTokens?.[providerId]) {
          account.providerTokens ??= {};
          account.providerTokens[providerId] = snapshotAccount.providerTokens[providerId];
        }
        if (providerId === "openai-codex" && snapshotAccount.config.codexRefreshToken !== undefined) {
          account.config.codexRefreshToken = snapshotAccount.config.codexRefreshToken;
        }
      }

      // Update ONLY providerId's credential in account.config.credentials
      const snapshotCred = snapshotAccount.config.credentials?.find((c) => c.provider === providerId);
      if (snapshotCred) {
        if (!account.config.credentials) {
          account.config.credentials = [{ ...snapshotCred }];
        } else {
          const idx = account.config.credentials.findIndex((c) => c.provider === providerId);
          if (idx >= 0) {
            account.config.credentials[idx] = { ...account.config.credentials[idx], ...snapshotCred };
          } else {
            account.config.credentials.push({ ...snapshotCred });
          }
        }
      }
      account.consecutiveErrors = 0;
    })();

    providerMap.set(flightKey, refreshPromise);
    try {
      await refreshPromise;
      const currentGen = getCredentialGeneration(account, providerId);
      if (currentGen !== startGen) {
        return this.ensureValidTokenForProvider(account, providerId);
      }
    } finally {
      providerMap.delete(flightKey);
      if (providerMap.size === 0) {
        this.inFlightRefreshes.delete(account);
      }
    }
  }

  private isCodexPoolKey(modelKey: string): boolean {
    return modelKey === CODEX_QUOTA_MODEL_KEY ||
      modelKey.startsWith(`${CODEX_QUOTA_MODEL_KEY}:`);
  }

  private async ensureValidTokenForModel(
    account: AccountRuntime,
    modelKey: string | null,
  ): Promise<void> {
    if (modelKey) {
      const providerId = getProviderIdForPoolKey(modelKey);
      await this.ensureValidToken(account, providerId);
      return;
    }
    await this.ensureValidToken(account);
  }

  markProviderInvalid(
    account: AccountRuntime,
    providerId: string,
    reason: string,
  ): void {
    account.invalidProviders ??= {};
    account.invalidProviders[providerId] = reason;
    account.providerTokens ??= {};
    account.providerTokens[providerId] = { accessToken: null, tokenExpires: 0 };
    if (!account.flagged) account.lastError = reason;
    if (providerId === DEFAULT_PROVIDER) this.reconcileDynamicCatalog();
    if (providerId === ANTIGRAVITY_AGY_PROVIDER_ID) {
      getAgyLanguageServerManager().invalidateAccountWorker(account, reason);
    }
    this.log(`${account.config.email}: ${providerId} credential requires re-authentication`, "warn");
    this.scheduleStateSave();
  }

  setProviderCooldown(
    account: AccountRuntime,
    providerId: string,
    durationMs: number,
  ): void {
    account.providerCooldowns ??= {};
    account.providerCooldowns[providerId] = Math.max(
      account.providerCooldowns[providerId] ?? 0,
      Date.now() + Math.max(0, durationMs),
    );
    this.scheduleStateSave();
  }

  private isAvailable(account: AccountRuntime, now: number): boolean {
    if (account.disabled) return false;
    if (account.flagged) return false;
    const defaultCooldown = account.cooldownsByModel["__default__"] ?? 0;
    if (defaultCooldown > now) return false;
    return true;
  }

  private isAvailableForModel(
    account: AccountRuntime,
    modelKey: string,
    now: number,
    autoScope?: AutoAccountScope,
  ): boolean {
    if (!this.isAvailable(account, now)) return false;
    if (autoScope?.throttledAccountIds?.has(getAccountIdentity(account))) return false;
    const providerId = getProviderIdForPoolKey(modelKey);
    if (
      autoScope &&
      !this.evaluateModelAccess(
        account.config,
        autoScope.providerId,
        autoScope.modelId,
      ).eligible
    ) {
      return false;
    }
    if (account.invalidProviders?.[providerId]) return false;
    if (this.isProviderOffForAccount(account, providerId)) return false;
    if ((account.providerCooldowns?.[providerId] ?? 0) > now) return false;
    const modelCooldown = this.getAccountModelCooldown(account, modelKey);
    if (modelCooldown > now) return false;
    // Ollama Cloud quota pools impose no per-account concurrency
    // limit. Antigravity keeps it so long streams don't pile up on a
    // single account while siblings sit idle.
    if (
      !isOllamaQuotaPoolKey(modelKey) &&
      account.inFlightRequests >=
      (this.config.maxConcurrentRequestsPerAccount ?? 5)
    )
      return false;
    if (this.getUnavailableReasonForModel(account, modelKey, now)) return false;
    return true;
  }

  // Mark an account as flagged for infringement/abuse. Immediately excluded from rotation.
  markFlagged(
    account: AccountRuntime,
    reason: string,
    options: { triggerProtectivePause?: boolean } = {},
  ): void {
    if (!account.flagged || !account.flaggedAt) account.flaggedAt = Date.now();
    account.flagged = true;
    account.lastError = reason;
    account.inFlightRequests = 0;
    account.inFlightByModel = {};
    this.reconcileDynamicCatalog();
    this.requestWaiterDrain();
    this.log(`${account.config.email}: FLAGGED - ${reason}`, "error");
    const triggerProtectivePause = options.triggerProtectivePause ?? true;
    if (triggerProtectivePause && this.shouldTriggerProtectivePause(reason)) {
      this.protectivePauseUntil =
        Date.now() + (this.config.protectivePauseMs ?? 6 * 60 * 60 * 1000);
      this.protectivePauseReason = `${account.config.email}: ${reason}`;
      this.log(
        `Protective pause enabled for ${Math.ceil((this.protectivePauseUntil - Date.now()) / 1000)}s after serious provider flag`,
        "warn",
      );
    }
    this.scheduleStateSave();
  }

  startRequest(
    account: AccountRuntime,
    modelKey?: string,
    providerId?: string,
    switchScopeOverride?: string,
  ): void {
    const key = modelKey ?? "__default__";
    const requestProviderId = providerId ?? getProviderIdForPoolKey(key);
    const switchScope =
      switchScopeOverride ?? this.resolveSwitchCooldownScopeKey(modelKey, requestProviderId);
    this.recordProviderAccountActivity(account, switchScope);
    const accountId = getAccountIdentity(account);
    const leaseKey = `${accountId}::${key}::${requestProviderId}`;
    const queue = this.activeSwitchScopesByLease.get(leaseKey);
    if (queue) {
      queue.push(switchScope);
    } else {
      this.activeSwitchScopesByLease.set(leaseKey, [switchScope]);
    }
    this.lastSwitchScopeByAccountPool.set(`${accountId}::${key}`, switchScope);
    // Ollama Cloud imposes no per-account concurrency limit, so its
    // requests must not activate in-flight tracking at all (the monthly
    // pool and raw ollama model names from benchmark probes).
    if (isOllamaQuotaPoolKey(key) || requestProviderId === "ollama") {
      this.consumeTokenBucket(account, Date.now());
      return;
    }
    account.inFlightByModel[key] = (account.inFlightByModel[key] ?? 0) + 1;
    this.recalculateInFlightRequests(account);
    this.requestCursorIndex = this.accounts.indexOf(account);
    this.consumeTokenBucket(account, Date.now());
  }

  finishRequest(account: AccountRuntime, modelKey?: string, providerId?: string): void {
    const key = modelKey ?? "__default__";
    const requestProviderId = providerId ?? getProviderIdForPoolKey(key);
    const accountId = getAccountIdentity(account);
    const leaseKey = `${accountId}::${key}::${requestProviderId}`;
    const queue = this.activeSwitchScopesByLease.get(leaseKey);
    const switchScope =
      queue && queue.length > 0
        ? queue.shift()!
        : this.resolveSwitchCooldownScopeKey(modelKey, requestProviderId);
    if (queue && queue.length === 0) {
      this.activeSwitchScopesByLease.delete(leaseKey);
    }
    this.recordProviderAccountActivity(account, switchScope);
    if (isOllamaQuotaPoolKey(key) || requestProviderId === "ollama") return;
    account.inFlightByModel[key] = Math.max(
      0,
      (account.inFlightByModel[key] ?? 0) - 1,
    );
    if (account.inFlightByModel[key] === 0) delete account.inFlightByModel[key];
    this.recalculateInFlightRequests(account);
    this.requestWaiterDrain();
  }

  private recalculateInFlightRequests(account: AccountRuntime): void {
    account.inFlightRequests = Object.values(account.inFlightByModel).reduce(
      (sum, count) => sum + count,
      0,
    );
  }

  private isProviderEligibleForKey(
    account: AccountRuntime,
    modelKey: string,
  ): boolean {
    return this.getProviderEligibilityRejection(account, modelKey) === null;
  }

  private getProviderEligibilityRejection(
    account: AccountRuntime,
    modelKey: string,
    now = Date.now(),
  ): { reason: RoutingRejectionReason; detail: string } | null {
    const accountId = getAccountIdentity(account);
    if (
      dynamicCatalog.hasOwnershipForModel(modelKey) &&
      !dynamicCatalog.hasModelForAccount(accountId, modelKey)
    ) {
      return {
        reason: "provider-ineligible",
        detail: "account does not own this provider model",
      };
    }
    const providerId = getProviderIdForPoolKey(modelKey);
    if (!hasCredential(account.config, providerId)) {
      return {
        reason: "provider-ineligible",
        detail: `account has no ${providerId} credential for this provider pool`,
      };
    }
    if (account.quarantinedProviders?.[providerId]) {
      return {
        reason: "provider-ineligible",
        detail: `${providerId} is quarantined by the provider`,
      };
    }
    if (account.invalidProviders?.[providerId]) {
      return {
        reason: "provider-ineligible",
        detail: `${providerId} credential is invalid; re-authentication required`,
      };
    }
    if (isProviderTurnedOff(this.config, providerId)) {
      return {
        reason: "provider-ineligible",
        detail: `${getProviderAdapter(providerId).displayName} is turned off on the Models page`,
      };
    }
    if (account.disabledProviders?.includes(providerId)) {
      return {
        reason: "provider-ineligible",
        detail: `${getProviderAdapter(providerId).displayName} is turned off for this account`,
      };
    }
    if (
      providerId === "openai-codex" &&
      !getProviderAdapter(providerId).hasValidCredentials(account)
    ) {
      return {
        reason: "provider-ineligible",
        detail: "Codex credential is missing or empty",
      };
    }
    if ((account.providerCooldowns?.[providerId] ?? 0) > now) {
      return {
        reason: "cooldown",
        detail: "provider cooldown active",
      };
    }
    return null;
  }

  /** Public pool-key resolution for quota routing display/logging. */
  resolveQuotaModelKeyForDisplay(model: string, providerId?: string): string {
    return this.resolveRequestPoolKey(model, providerId);
  }

  /** Preserve the exact identity of models learned from the runtime catalog. */
  resolveObservedModelKey(model: string): string {
    return dynamicCatalog.getObservedModelId(model) ?? resolveDisplayModelKey(model);
  }

  private resolveRequestPoolKey(model: string, providerId?: string): string {
    return this.resolvePoolKeyForModel(model, providerId) ?? "__default__";
  }

  private resolvePoolKeyForModel(model: string, providerId?: string): string | null {
    const normalizedModel = model.trim().toLowerCase();
    // Decide the provider first: the Google pool shortcuts below must not
    // capture a request that is pinned or routed to another provider.
    const provider = providerId ?? routedProviderId(this, model);
    if (!provider || provider === DEFAULT_PROVIDER) {
      if (dynamicCatalog.wasDiscovered(model)) return normalizedModel;
      if (this.hasRelevantQuotaStateForModel(normalizedModel, Date.now())) {
        return normalizedModel;
      }
    }
    const context = {
      ollamaModels: this.ollamaModels,
      codexModels: this.codexModels,
      agyModels: this.agyModels,
    };
    const adapter = provider
      ? getProviderAdapter(provider)
      : findProviderForModel(model, context);
    if (adapter?.getPoolKey) {
      return adapter.getPoolKey(model);
    }
    return resolveQuotaModelKey(model) ?? null;
  }

  private hasRelevantQuotaStateForModel(modelKey: string, now: number): boolean {
    if ((this.modelBreakers[modelKey] ?? 0) > now) return true;
    if (
      this.accounts.some(
        (account) => (account.cooldownsByModel[modelKey] ?? 0) > now,
      )
    ) return true;
    if (
      Object.entries(this.projectModelBreakers).some(([key, deadline]) =>
        key.endsWith(`::${modelKey}`) && deadline > now
      )
    ) return true;
    const windowMs = this.config.projectCircuitBreakerWindowMs ?? 10 * 60 * 1000;
    return this.provider429Events.some(
      (event) => event.modelKey === modelKey && now - event.ts <= windowMs,
    );
  }

  private isKnownDynamicPoolKey(modelKey: string, account?: AccountRuntime): boolean {
    const normalized = modelKey.trim().toLowerCase();
    if (!normalized) return false;
    if (account && account.quota.some((q) => q.modelKey.toLowerCase() === normalized)) {
      return true;
    }
    if (this.accounts.some((a) => a.quota.some((q) => q.modelKey.toLowerCase() === normalized))) {
      return true;
    }
    return dynamicCatalog.hasQuotaPool(normalized, account ? getAccountIdentity(account) : undefined);
  }

  private resolveQuotaStateKey(modelKey: string): string {
    const normalized = modelKey.trim().toLowerCase();
    const dynamicPool = dynamicCatalog.resolveQuotaPool(modelKey);
    if (dynamicPool) return dynamicPool;
    if (this.isKnownDynamicPoolKey(normalized)) return normalized;
    return resolveQuotaModelKey(modelKey) ?? modelKey;
  }

  private resolveAccountQuotaStateKey(account: AccountRuntime, modelKey: string): string {
    const normalized = modelKey.trim().toLowerCase();
    if (isImageGenerationModel(normalized)) return IMAGE_QUOTA_POOL_KEY;
    const accountId = getAccountIdentity(account);
    const accountPool = dynamicCatalog.resolveQuotaPoolForAccount(accountId, modelKey);
    if (
      accountPool &&
      (account.quota.length === 0 ||
        account.quota.some((q) => q.modelKey === accountPool) ||
        getProviderIdForPoolKey(accountPool) !== DEFAULT_PROVIDER)
    ) {
      return accountPool;
    }
    if (this.isKnownDynamicPoolKey(normalized, account)) return normalized;
    return this.resolveQuotaStateKey(modelKey);
  }

  private getAccountModelCooldown(account: AccountRuntime, modelKey: string): number {
    const accountPoolKey = this.resolveAccountPoolKey(account, modelKey);
    const accountStateKey = this.resolveAccountQuotaStateKey(account, modelKey);
    return Math.max(
      account.cooldownsByModel[accountPoolKey] ?? 0,
      account.cooldownsByModel[accountStateKey] ?? 0,
      account.cooldownsByModel[modelKey] ?? 0,
    );
  }

  /** Map a candidate key (model name or pool key) to the account's pool key. */
  private resolvePoolKey(account: AccountRuntime, key: string): string {
    if (
      hasCredential(account.config, "ollama") &&
      !isOllamaQuotaPoolKey(key) &&
      this.ollamaModels.has(key)
    ) {
      return "monthly";
    }
    return key;
  }

  /** Resolve upstream models and already-published quota keys to one account pool. */
  private resolveAccountPoolKey(
    account: AccountRuntime,
    key: string,
    providerId?: string,
  ): string {
    const scopedProvider =
      providerId && providerId !== DEFAULT_PROVIDER ? providerId : undefined;
    if (!scopedProvider) {
      // Image models have their own quota pool: their weekly exhaustion
      // (multi-day retry) must never cooldown the Gemini text pool, and
      // text-pool cooldowns must not block image requests either.
      if (isImageGenerationModel(key)) {
        return this.resolvePoolKey(account, IMAGE_QUOTA_POOL_KEY);
      }
      const kickstartPool = QUOTA_POOL_FOR_KICKSTART_MODEL[key];
      if (kickstartPool) return this.resolvePoolKey(account, kickstartPool);
      const accountId = getAccountIdentity(account);
      const accountPool = dynamicCatalog.resolveQuotaPoolForAccount(accountId, key);
      if (
        accountPool &&
        (account.quota.length === 0 ||
          account.quota.some((quota) => quota.modelKey === accountPool) ||
          getProviderIdForPoolKey(accountPool) !== DEFAULT_PROVIDER)
      ) {
        return this.resolvePoolKey(account, accountPool);
      }
      const dynamicPool = dynamicCatalog.resolveQuotaPool(key);
      if (
        dynamicPool &&
        (account.quota.length === 0 ||
          account.quota.some((quota) => quota.modelKey === dynamicPool))
      ) {
        return this.resolvePoolKey(account, dynamicPool);
      }
    }
    if (
      (!scopedProvider && Object.values(QUOTA_POOL_FOR_KICKSTART_MODEL).includes(key)) ||
      account.quota.some((quota) => quota.modelKey === key) ||
      this.isKnownDynamicPoolKey(key, account) ||
      getProviderIdForPoolKey(key) !== DEFAULT_PROVIDER
    ) {
      return this.resolvePoolKey(account, key);
    }
    const modelPool =
      this.resolvePoolKeyForModel(key, scopedProvider) ?? resolveQuotaModelKey(key);
    return this.resolvePoolKey(account, modelPool ?? "__default__");
  }

  private scheduleServeQuotaRefresh(
    account: AccountRuntime,
    options?: {
      force?: boolean;
      mode?: "full" | "quota-only";
      forceRefresh?: boolean;
    },
  ): void {
    if (this.quotaPollingStopped || account.disabled || account.flagged) return;
    const now = Date.now();
    const lastAttempt = this.lastServeQuotaRefreshAt.get(account) ?? 0;
    if (
      !options?.force &&
      account.lastQuotaPoll > 0 &&
      now - lastAttempt < AccountRotator.SERVE_QUOTA_REFRESH_DEBOUNCE_MS
    ) {
      return;
    }
    this.lastServeQuotaRefreshAt.set(account, now);
    const needsFull =
      options?.mode === "full" ||
      account.lastQuotaPoll === 0 ||
      agyModelCatalog.getModelIds().length === 0;
    const agyRefreshMode: "full" | "quota-only" = needsFull ? "full" : "quota-only";
    const forceRefresh = options?.forceRefresh ?? true;
    void this.pollAccountQuota(account, {
      skipAgy: false,
      agyRefreshMode,
      forceRefresh,
    }).catch(() => undefined);
  }

  private formatExhaustedQuotaDisplayName(modelKey: string): string {
    if (modelKey === AGY_QUOTA_POOL_GEMINI) return "AGY Gemini";
    if (modelKey === AGY_QUOTA_POOL_CLAUDE) return "AGY Claude / GPT";
    if (modelKey === CODEX_QUOTA_MODEL_KEY) return "Codex";
    return QUOTA_MODEL_KEYS[modelKey]?.display ?? modelKey;
  }

  private reconcileExpiredQuotaWindows(
    account: AccountRuntime,
    now = Date.now(),
  ): boolean {
    if (account.quota.length === 0) return false;
    let anyChanged = false;
    const nextQuota: ModelQuota[] = [];
    for (const row of account.quota) {
      const reconciled = reconcileQuotaRowReset(row, now);
      nextQuota.push(reconciled.quota);
      const cooldown = account.cooldownsByModel[row.modelKey];
      const blockingResetAt =
        reconciled.quota.percentRemaining === 0 && reconciled.quota.resetTime
          ? Date.parse(reconciled.quota.resetTime)
          : NaN;
      if (
        cooldown !== undefined &&
        Number.isFinite(blockingResetAt) &&
        blockingResetAt > now &&
        cooldown < blockingResetAt
      ) {
        account.cooldownsByModel[row.modelKey] = blockingResetAt;
        anyChanged = true;
      } else if (reconciled.changed) {
        anyChanged = true;
        if (cooldown !== undefined && cooldown <= now) {
          delete account.cooldownsByModel[row.modelKey];
        }
      }
    }
    if (anyChanged) {
      account.quota = nextQuota;
      this.scheduleStateSave();
      this.requestWaiterDrain();
    }
    return anyChanged;
  }

  private isRoutableForModel(
    account: AccountRuntime,
    modelKey: string,
    now: number,
    autoScope?: AutoAccountScope,
  ): boolean {
    this.reconcileExpiredQuotaWindows(account, now);
    modelKey = this.resolvePoolKey(account, modelKey);
    if (!this.isProviderEligibleForKey(account, modelKey)) return false;
    if (!this.isAvailableForModel(account, modelKey, now, autoScope)) return false;
    if (this.getModelQuota(account, modelKey) === 0) return false;
    if (!this.isFreshWindowAllowed(account, modelKey)) return false;
    if ((this.config.routingPolicy || "timer-first") === "hybrid") {
      const tokenSnapshot = this.getTokenBucketSnapshot(account, now);
      if (tokenSnapshot.enabled && tokenSnapshot.tokens < 1) return false;
    }
    return true;
  }

  private getRequestAvailabilityTimes(
    model: string | undefined,
    now: number,
    providerId?: string,
    autoScope?: AutoAccountScope,
  ): number[] {
    const retryTimes: number[] = [];
    if (this.protectivePauseUntil > now)
      retryTimes.push(this.protectivePauseUntil);
    const modelKey = model
      ? (this.resolvePoolKeyForModel(model, providerId) ?? resolveQuotaModelKey(model) ?? "__default__")
      : "__default__";
    const quotaStateKey = this.resolveQuotaStateKey(modelKey);
    const dailyResetAt = nextUtcDayStartMs(now);
    const modelBreaker = this.modelBreakers[quotaStateKey] ?? 0;
    if (modelBreaker > now) retryTimes.push(modelBreaker);
    const targetProviderId = providerId ?? getProviderIdForPoolKey(modelKey);
    const fallbackTarget =
      modelKey !== "__default__"
        ? this.resolveFallbackTarget(modelKey, now, autoScope, targetProviderId)
        : null;
    const switchKey =
      fallbackTarget?.switchKey ??
      this.resolveSwitchCooldownScopeKey(modelKey, targetProviderId);
    const switchCooldownUntil = this.providerSwitchCooldownUntil.get(switchKey) ?? 0;
    if (switchCooldownUntil > now) retryTimes.push(switchCooldownUntil);
    for (const account of this.accounts) {
      if (account.disabled || account.flagged) continue;
      const candidateProviderId = providerId ?? getProviderIdForPoolKey(modelKey);
      if (this.getProviderEligibilityRejection(account, modelKey, now)?.reason === "provider-ineligible") continue;
      if (
        autoScope &&
        !this.evaluateModelAccess(
          account.config,
          autoScope.providerId,
          autoScope.modelId,
        ).eligible
      ) {
        continue;
      }
      if (
        !hasCredential(account.config, candidateProviderId) ||
        account.invalidProviders?.[candidateProviderId] ||
        this.isProviderOffForAccount(account, candidateProviderId)
      ) {
        continue;
      }
      const providerCooldown = account.providerCooldowns?.[candidateProviderId] ?? 0;
      if (providerCooldown > now) retryTimes.push(providerCooldown);
      if (this.isDailySafetyStopped(account, now))
        retryTimes.push(dailyResetAt);
      const accountQuotaStateKey = this.resolveAccountQuotaStateKey(account, modelKey);
      const accountModelBreaker = this.modelBreakers[accountQuotaStateKey] ?? 0;
      if (accountModelBreaker > now) retryTimes.push(accountModelBreaker);
      const cooldown = Math.max(
        this.getAccountModelCooldown(account, modelKey),
        account.cooldownsByModel.__default__ ?? 0,
      );
      if (cooldown > now) retryTimes.push(cooldown);
      const projectId = this.getProjectIdForModel(account, modelKey);
      if (projectId) {
        const projectBreaker =
          this.projectModelBreakers[projectModelKey(projectId, accountQuotaStateKey)] ?? 0;
        if (projectBreaker > now) retryTimes.push(projectBreaker);
      }
      if ((this.config.routingPolicy || "timer-first") === "hybrid") {
        const tokenSnapshot = this.getTokenBucketSnapshot(account, now);
        if (
          tokenSnapshot.enabled &&
          tokenSnapshot.tokens < 1 &&
          tokenSnapshot.nextRefillInMs > 0
        ) {
          retryTimes.push(now + tokenSnapshot.nextRefillInMs);
        }
      }
    }
    return retryTimes;
  }

  private getNextRequestAvailabilityAt(
    model?: string,
    providerId?: string,
    autoScope?: AutoAccountScope,
  ): number | null {
    const now = Date.now();
    const retryTimes = this.getRequestAvailabilityTimes(model, now, providerId, autoScope);
    return retryTimes.length > 0 ? Math.min(...retryTimes) : null;
  }

  getRetryAfterMs(model?: string, providerId?: string, autoScope?: AutoAccountScope): number {
    const now = Date.now();
    const retryTimes = this.getRequestAvailabilityTimes(model, now, providerId, autoScope ?? this.getExplicitAccessScope(model, providerId));
    if (retryTimes.length === 0) return 0;
    return Math.max(1000, Math.min(...retryTimes) - now);
  }

  private isRetiredUnownedModel(modelKey: string, now: number): boolean {
    if (this.accounts.length === 0) return false;
    if (!dynamicCatalog.hasOwnershipForModel(modelKey)) return false;
    if (
      this.accounts.some((account) =>
        dynamicCatalog.hasModelForAccount(getAccountIdentity(account), modelKey),
      )
    ) {
      return false;
    }
    if ((this.modelBreakers[modelKey] ?? 0) > now) return false;
    for (const [key, until] of Object.entries(this.projectModelBreakers)) {
      if (until > now && key.split("::")[1] === modelKey) return false;
    }
    for (const account of this.accounts) {
      if ((account.cooldownsByModel[modelKey] ?? 0) > now) return false;
      if ((account.inFlightByModel[modelKey] ?? 0) > 0) return false;
      if (account.quota.some((quota) => quota.modelKey === modelKey)) {
        return false;
      }
    }
    return true;
  }

  private isInactiveStaleModelState(modelKey: string, now: number): boolean {
    if (modelKey === "__default__") {
      return !this.accounts.some(
        (account) => (account.inFlightByModel["__default__"] ?? 0) > 0,
      );
    }
    if (this.accounts.length === 0) return false;
    if ((this.modelBreakers[modelKey] ?? 0) > now) return false;
    for (const [key, until] of Object.entries(this.projectModelBreakers)) {
      const separator = key.lastIndexOf("::");
      if (until > now && separator >= 0 && key.slice(separator + 2) === modelKey) {
        return false;
      }
    }
    for (const account of this.accounts) {
      if ((account.cooldownsByModel[modelKey] ?? 0) > now) return false;
      if ((account.inFlightByModel[modelKey] ?? 0) > 0) return false;
      if (
        account.quota.some(
          (quota) =>
            quota.modelKey === modelKey &&
            hasCredential(
              account.config,
              quota.providerId ?? getProviderIdForPoolKey(quota.modelKey),
            ),
        )
      ) {
        return false;
      }
    }
    const providerId = getProviderIdForPoolKey(modelKey);
    return this.accounts.every(
      (account) =>
        !hasCredential(account.config, providerId) ||
        account.disabled ||
        account.flagged ||
        Boolean(account.invalidProviders?.[providerId]) ||
        this.isProviderOffForAccount(account, providerId),
    );
  }

  getStatus(): StatusResponse {
    const now = Date.now();
    let prunedExpiredCooldowns = false;
    for (const account of this.accounts) {
      this.reconcileExpiredQuotaWindows(account, now);
      if (this.pruneExpiredCooldowns(account, now)) {
        prunedExpiredCooldowns = true;
      }
    }
    if (prunedExpiredCooldowns) {
      this.scheduleStateSave();
    }
    this.refreshHealthScores(now);

    // Build per-model active account map from accounts that can actually serve now.
    const activeAccounts: Record<string, string> = {};
    for (const [model, mState] of this.modelState.entries()) {
      const account = this.accounts[mState.activeAccountIndex];
      if (account && this.isRoutableForModel(account, model, now)) {
        activeAccounts[model] = account.config.email;
      }
    }

    const accounts: AccountStatus[] = this.accounts.map((a) => {
      // Determine which models this account is active for
      const activeForModels: string[] = [];
      for (const [model, mState] of this.modelState.entries()) {
        if (
          this.accounts[mState.activeAccountIndex] === a &&
          this.isRoutableForModel(a, model, now)
        ) {
          activeForModels.push(model);
        }
      }
      const status = this.getAccountStatusForUi(a, now, activeForModels);
      const tokenBucket = this.getTokenBucketSnapshot(a, now);

      return {
        id: getAccountIdentity(a),
        email: a.config.email,
        provider:
          (a.config.credentials ?? []).map((c) => c.provider).join("+") ||
          a.config.provider ||
          "google-antigravity",
        label: a.config.label || a.config.email,
        status,
        activeForModels,
        requestsSinceRotation: a.requestsSinceRotation,
        totalRequests: a.totalRequests,
        dailyRequestCount: this.getAccountDailyCount(a, now),
        dailyAccountStopRequests: this.config.dailyAccountStopRequests ?? 350,
        dailyProjectRequestCount: this.getProjectDailyCount(this.getAccountProjectId(a),
          now,
        ),
        dailyProjectStopRequests: this.config.dailyProjectStopRequests ?? 1200,
        cooldownsByModel: a.cooldownsByModel,
        lastUsed: a.lastUsed,
        lastError: a.lastError,
        ...(a.flagged && a.flaggedAt ? { flaggedAt: a.flaggedAt } : {}),
        consecutiveErrors: a.consecutiveErrors,
        hasValidToken: !!(a.accessToken && a.tokenExpires > now),
        invalidProviders: a.invalidProviders,
        quarantinedProviders: a.quarantinedProviders,
        providerCooldowns: a.providerCooldowns,
        ...(a.disabledProviders?.length
          ? { disabledProviders: [...a.disabledProviders] }
          : {}),
        quota: a.quota,
        inFlightRequests: a.inFlightRequests,
        inFlightByModel: a.inFlightByModel,
        proDetected: isPaidAccountConfig(a.config),
        tier: a.config.tier || "unknown",
        healthScore: a.healthScore,
        tokenBucket,
        allowFreshWindowStartsOverride: a.allowFreshWindowStartsOverride,
        effectiveFreshWindowStartsAllowed:
          this.isEffectiveFreshWindowAllowed(a),
        authWarning: buildAccountAuthWarning(a),
      };
    });

    const routingHealth = this.getRoutingHealth(now, accounts);
    const knownModels = new Set<string>();
    let prunedStaleModelState = false;
    for (const model of [...this.modelState.keys()]) {
      if (
        this.isRetiredUnownedModel(model, now) ||
        this.isInactiveStaleModelState(model, now)
      ) {
        this.modelState.delete(model);
        prunedStaleModelState = true;
        continue;
      }
      knownModels.add(model);
    }
    if (prunedStaleModelState) {
      this.scheduleStateSave();
    }
    for (const [model, until] of Object.entries(this.modelBreakers)) {
      if (until > now) knownModels.add(model);
    }
    for (const [key, until] of Object.entries(this.projectModelBreakers)) {
      if (until <= now) continue;
      const model = key.split("::")[1];
      if (model) knownModels.add(model);
    }
    for (const account of this.accounts) {
      for (const quota of account.quota) {
        if (
          hasCredential(
            account.config,
            quota.providerId ?? getProviderIdForPoolKey(quota.modelKey),
          )
        ) {
          knownModels.add(quota.modelKey);
        }
      }
      for (const [cooldownModel, until] of Object.entries(account.cooldownsByModel)) {
        if (cooldownModel !== "__default__" && until > now) {
          knownModels.add(cooldownModel);
        }
      }
    }
    const routingDiagnostics: Record<string, RoutingModelDiagnostics> = {};
    for (const modelKey of knownModels) {
      if (modelKey === "__default__" || isDeprecatedAntigravityModel(modelKey)) {
        continue;
      }
      routingDiagnostics[modelKey] = this.buildRoutingDiagnostics(
        modelKey,
        now,
      );
    }
    this.routingDiagnostics = routingDiagnostics;

    const updateInfo = getUpdateInfo();

    // Build circuit breaker summary for the dashboard
    const modelBreakersSummary: Record<
      string,
      { until: number; remainingMs: number }
    > = {};
    for (const [key, until] of Object.entries(this.modelBreakers)) {
      if (until > now) {
        modelBreakersSummary[key] = { until, remainingMs: until - now };
      }
    }
    const projectBreakersSummary: Record<
      string,
      { until: number; remainingMs: number }
    > = {};
    for (const [key, until] of Object.entries(this.projectModelBreakers)) {
      if (until > now) {
        projectBreakersSummary[key] = { until, remainingMs: until - now };
      }
    }

    const adminWarning = getConfiguredAdminToken()
      ? null
      : `Admin routes are exposed on ${this.config.bindHost}:${this.config.proxyPort} because TUXEVIL_ROTATOR_ADMIN_TOKEN is not configured.`;
    const proxyWarning = getProxyExposureWarning(this.config, IN_CONTAINER);

    return {
      version: updateInfo.currentVersion,
      proxyPort: this.config.proxyPort,
      requestsPerRotation: this.config.requestsPerRotation,
      maxConcurrentRequestsPerAccount:
        this.config.maxConcurrentRequestsPerAccount ?? 5,
      activeAccounts,
      totalRequestsAllAccounts: this.accounts.reduce(
        (sum, a) => sum + a.totalRequests,
        0,
      ),
      uptime: now - this.startTime,
      protectivePauseUntil: this.protectivePauseUntil,
      protectivePauseRemaining: Math.max(0, this.protectivePauseUntil - now),
      protectivePauseReason: this.isProtectivePauseActive(now)
        ? this.protectivePauseReason
        : null,
      operatorControls: {
        allowFreshWindowStarts: this.allowFreshWindowStarts,
        autoWarmupEnabled: this.autoWarmupEnabled,
        googleKickstartEnabled: isGoogleKickstartEnabled(),
      },
      security: {
        adminTokenConfigured: !!getConfiguredAdminToken(),
        warning: [adminWarning, proxyWarning].filter(Boolean).join(" ") || null,
        bindHost: this.config.bindHost || "0.0.0.0",
        inContainer: IN_CONTAINER,
      },
      routingDiagnostics,
      circuitBreakers: {
        model: modelBreakersSummary,
        project: projectBreakersSummary,
      },
      routingHealth,
      accounts,
      recentEvents: [...this.recentEvents],
      requestLog: this.requestLog.slice(0, 100),
      tokenUsage: this.getTokenUsage(),
      latencyStats: this.getLatencyStats(),
      updateInfo,
      notifications: getNotifications(),
      hostedOAuthConfigured: isHostedOAuthConfigured(),
      ollamaModels: this.getOllamaModels(),
      codexModels: this.getCodexModels(),
      agyModels: this.getAgyModels(),
      modelCatalogRevision: getModelCatalogRevision(this),
      predictions: this.getPredictionSummary(),
    };
  }

  getConfig(): Config {
    return applyConfigDefaults(structuredClone(this.config));
  }

  getPublicConfig(): Config {
    return redactTypeSafeRoutingInConfig(this.getConfig());
  }

  async replaceConfig(nextConfig: Config): Promise<void> {
    const normalized = applyConfigDefaults(nextConfig);
    const incomingTypeSafe = normalized.typesafeRouting;
    const existingTypeSafe = this.config.typesafeRouting;
    if (existingTypeSafe && incomingTypeSafe) {
      const incomingKey = incomingTypeSafe.apiKey;
      normalized.typesafeRouting = {
        ...existingTypeSafe,
        ...incomingTypeSafe,
        apiKey:
          !incomingKey || isRedactedSecret(incomingKey)
            ? existingTypeSafe.apiKey
            : incomingKey,
      };
    } else if (existingTypeSafe && !incomingTypeSafe) {
      // Public dashboard exports omit the secret; preserve it on unrelated
      // config edits instead of disabling Jev unexpectedly.
      normalized.typesafeRouting = existingTypeSafe;
    } else if (incomingTypeSafe && isRedactedSecret(incomingTypeSafe.apiKey)) {
      normalized.typesafeRouting = { ...incomingTypeSafe, apiKey: undefined };
    }
    const unmatchedExisting = [...this.accounts];
    const matchAndReuseAccount = (config: AccountConfig): AccountRuntime => {
      const targetId = getAccountIdentity(config);
      const exactIdx = unmatchedExisting.findIndex(
        (a) => getAccountIdentity(a.config) === targetId,
      );
      if (exactIdx !== -1) {
        const [existing] = unmatchedExisting.splice(exactIdx, 1);
        existing.config = {
          ...existing.config,
          ...config,
          credentials: mergeCredentials(existing.config.credentials, config.credentials),
        };
        return existing;
      }

      const matchingIndices: number[] = [];
      for (let i = 0; i < unmatchedExisting.length; i++) {
        if (areAccountIdentitiesCompatible(config, unmatchedExisting[i].config)) {
          matchingIndices.push(i);
        }
      }

      if (matchingIndices.length === 1) {
        const [existing] = unmatchedExisting.splice(matchingIndices[0], 1);
        existing.config = {
          ...existing.config,
          ...config,
          credentials: mergeCredentials(existing.config.credentials, config.credentials),
        };
        return existing;
      }

      return {
        config,
        accessToken: null,
        tokenExpires: 0,
        requestsSinceRotation: 0,
        totalRequests: 0,
        cooldownsByModel: {},
        quotaExhaustedAt: 0,
        quota: [],
        lastQuotaPoll: 0,
        lastUsed: 0,
        lastError: null,
        consecutiveErrors: 0,
        disabled: false,
        flagged: false,
        inFlightRequests: 0,
        inFlightByModel: {},
        allowFreshWindowStartsOverride: false,
        dailyRequestCount: 0,
        dailyRequestDay: currentUtcDay(),
        healthScore: 1,
        tokenBucket: {
          tokens: Math.max(
            0,
            Math.min(
              this.config.tokenBucketInitialTokens ?? 50,
              this.config.tokenBucketMaxTokens ?? 50,
            ),
          ),
          lastRefillAt: Date.now(),
        },
      };
    };

    const previousAccounts = this.accounts;
    const mergedAccounts = normalized.accounts.map(matchAndReuseAccount);
    this.config = { ...normalized, accounts: mergedAccounts.map((account) => account.config) };
    this.accounts = mergedAccounts;

    const remapIndex = (oldIndex: number): number => {
      const prev = previousAccounts[oldIndex];
      return prev ? mergedAccounts.indexOf(prev) : -1;
    };
    for (const [modelKey, mState] of this.modelState.entries()) {
      const mappedSticky =
        mState.stickyAccountIndex !== undefined ? remapIndex(mState.stickyAccountIndex) : -1;
      mState.stickyAccountIndex = mappedSticky >= 0 ? mappedSticky : undefined;

      const mappedActive = remapIndex(mState.activeAccountIndex);
      if (mappedActive >= 0) {
        mState.activeAccountIndex = mappedActive;
      } else if (mergedAccounts.length === 0) {
        this.modelState.delete(modelKey);
      } else {
        mState.activeAccountIndex =
          mappedSticky >= 0
            ? mappedSticky
            : Math.min(Math.max(0, mState.activeAccountIndex), mergedAccounts.length - 1);
        mState.requestsOnActiveAccount = 0;
      }
    }
    const mappedDefault = remapIndex(this.defaultIndex);
    this.defaultIndex =
      mappedDefault >= 0
        ? mappedDefault
        : mergedAccounts.length > 0
          ? Math.min(Math.max(0, this.defaultIndex), mergedAccounts.length - 1)
          : 0;
    const mappedCursor = remapIndex(this.requestCursorIndex);
    this.requestCursorIndex = mappedCursor >= 0 ? mappedCursor : 0;

    applyConfigOverrides(this.config);
    this.reconcileDynamicCatalog();
    this.requestWaiterDrain();
    await saveAccountsConfig(this.config);
    await this.saveState();
    this.refreshHealthScores();
  }

  getAccountCount(): number {
    return this.accounts.length;
  }

  /**
   * Get contextual data for telemetry flag reporting.
   * Returns anonymous pool state — no emails or PII.
   */
  getFlagContext(
    account: AccountRuntime,
    modelKey: string,
  ): {
    wasProAccount: boolean;
    accountQuotaPercent: number;
    timerType: string;
    poolSize: number;
    poolHealthyCount: number;
    protectivePauseTriggered: boolean;
    accountRequestsLastHour: number;
    uptimeSeconds: number;
  } {
    const now = Date.now();
    const quota = this.getModelQuota(account, modelKey);
    const timerType = this.getModelTimerType(account, modelKey);
    const healthyCount = this.accounts.filter(
      (a) => !a.disabled && !a.flagged && this.isAvailable(a, now),
    ).length;

    // Count requests in the last hour from request log
    const oneHourAgo = now - 3600_000;
    const label = account.config.label || account.config.email;
    const requestsLastHour = this.requestLog.filter(
      (e) => e.timestamp >= oneHourAgo && e.account === label,
    ).length;

    return {
      wasProAccount: isPaidAccountConfig(account.config),
      accountQuotaPercent: quota,
      timerType,
      poolSize: this.accounts.length,
      poolHealthyCount: healthyCount,
      protectivePauseTriggered: this.protectivePauseUntil > now,
      accountRequestsLastHour: requestsLastHour,
      uptimeSeconds: Math.round((now - this.startTime) / 1000),
    };
  }

  async addOrUpdateAccount(accountConfig: AccountConfig): Promise<void> {
    const normalizedConfig = normalizeAccountConfig(accountConfig);
    const receivesCodexCredential = normalizedConfig.credentials?.some(
      (credential) => credential.provider === "openai-codex",
    );
    const existingIndex = this.accounts.findIndex(
      (account) => account.config.email === normalizedConfig.email,
    );
    if (existingIndex >= 0) {
      const existing = this.accounts[existingIndex];
      existing.config = {
        ...existing.config,
        ...normalizedConfig,
        credentials: mergeCredentials(existing.config.credentials, normalizedConfig.credentials),
        tier: normalizedConfig.tier || existing.config.tier || "unknown",
      };
      const keepQuarantine = existing.flagged &&
        Boolean(existing.lastError?.startsWith(ANTIGRAVITY_QUARANTINE_PREFIX));
      existing.disabled = false;
      if (!keepQuarantine) {
        existing.flagged = false;
        delete existing.flaggedAt;
        existing.lastError = null;
      }
      existing.consecutiveErrors = 0;
      existing.accessToken = null;
      existing.tokenExpires = 0;
      const updatedProviders = new Set<string>(
        (normalizedConfig.credentials ?? []).map((credential) => credential.provider),
      );
      if (normalizedConfig.refreshToken) updatedProviders.add(DEFAULT_PROVIDER);
      if (updatedProviders.has(DEFAULT_PROVIDER)) {
        delete existing.tokenScopes;
        delete existing.aicodeEligibility;
        delete existing.aicodeState;
      }
      if (receivesCodexCredential) updatedProviders.add("openai-codex");
      for (const pid of updatedProviders) {
        if (existing.invalidProviders) {
          delete existing.invalidProviders[pid];
          if (Object.keys(existing.invalidProviders).length === 0) {
            delete existing.invalidProviders;
          }
        }
        if (existing.providerTokens) {
          delete existing.providerTokens[pid];
          if (Object.keys(existing.providerTokens).length === 0) {
            delete existing.providerTokens;
          }
        }
      }
      if (updatedProviders.has(ANTIGRAVITY_AGY_PROVIDER_ID)) {
        getAgyLanguageServerManager().invalidateAccountWorker(existing, "re-authenticated");
      }
      // Re-authentication updates the credential but never lifts a provider
      // quarantine: re-apply the block cleared above for quarantined providers.
      this.expandAntigravityQuarantineToFamily(existing);
      for (const providerId of Object.keys(existing.quarantinedProviders ?? {})) {
        this.applyProviderQuarantineBlock(existing, providerId, false);
      }
      this.config.accounts[existingIndex] = existing.config;
      this.log(`${normalizedConfig.email}: account updated via hosted login`);
    } else {
      const runtime: AccountRuntime = {
        config: { ...normalizedConfig, tier: normalizedConfig.tier || "unknown" },
        accessToken: null,
        tokenExpires: 0,
        requestsSinceRotation: 0,
        totalRequests: 0,
        cooldownsByModel: {},
        quotaExhaustedAt: 0,
        quota: [],
        lastQuotaPoll: 0,
        lastUsed: 0,
        lastError: null,
        consecutiveErrors: 0,
        disabled: false,
        flagged: false,
        inFlightRequests: 0,
        inFlightByModel: {},
        allowFreshWindowStartsOverride: false,
        dailyRequestCount: 0,
        dailyRequestDay: currentUtcDay(),
        healthScore: 1,
        tokenBucket: {
          tokens: Math.max(
            0,
            Math.min(
              this.config.tokenBucketInitialTokens ?? 50,
              this.config.tokenBucketMaxTokens ?? 50,
            ),
          ),
          lastRefillAt: Date.now(),
        },
      };
      this.accounts.push(runtime);
      this.config.accounts.push(runtime.config);
      this.log(`${accountConfig.email}: account added via hosted login`);
    }

    this.reconcileDynamicCatalog();
    await saveAccountsConfig(this.config);
    await this.saveState();
    this.requestWaiterDrain();
    void this.pollAllQuotas();
  }

  async removeAccount(email: string, providerId?: string): Promise<boolean> {
    const idx = this.accounts.findIndex((a) => a.config.email === email);
    if (idx < 0) return false;
    const account = this.accounts[idx];
    if (account.inFlightRequests > 0) {
      this.log(
        `${email}: refusing to remove - ${account.inFlightRequests} in-flight requests`,
        "warn",
      );
      return false;
    }

    if (providerId) {
      const { changed, remaining } = removeProviderFromAccountConfig(
        account.config,
        providerId,
      );
      if (!changed) return false;
      if (remaining) {
        account.config = remaining;
        const configIdx = this.config.accounts.findIndex((a) => a.email === email);
        if (configIdx >= 0) this.config.accounts[configIdx] = remaining;
        account.quota = account.quota.filter(
          (q) => getQuotaItemProviderId(q) !== providerId,
        );
        if (account.invalidProviders) {
          delete account.invalidProviders[providerId];
          if (Object.keys(account.invalidProviders).length === 0) {
            delete account.invalidProviders;
          }
        }
        if (account.providerCooldowns) {
          delete account.providerCooldowns[providerId];
          if (Object.keys(account.providerCooldowns).length === 0) {
            delete account.providerCooldowns;
          }
        }
        if (account.providerTokens) {
          delete account.providerTokens[providerId];
          if (Object.keys(account.providerTokens).length === 0) {
            delete account.providerTokens;
          }
        }
        if (account.disabledProviders) {
          const nextDisabled = account.disabledProviders.filter((id) => id !== providerId);
          account.disabledProviders = nextDisabled.length > 0 ? nextDisabled : undefined;
        }
        if (account.quarantinedProviders) {
          delete account.quarantinedProviders[providerId];
          if (Object.keys(account.quarantinedProviders).length === 0) {
            delete account.quarantinedProviders;
          }
        }
        if (providerId === DEFAULT_PROVIDER) {
          account.accessToken = null;
          account.tokenExpires = 0;
          delete account.tokenScopes;
          delete account.aicodeEligibility;
          delete account.aicodeState;
        }
        this.reconcileDynamicCatalog();
        await removeAccountFromConfig(email, providerId);
        if (providerId === ANTIGRAVITY_AGY_PROVIDER_ID) {
          await getAgyAccountVault().removeAccount(email).catch(() => undefined);
          if (!this.accounts.some((a) => hasCredential(a.config, ANTIGRAVITY_AGY_PROVIDER_ID))) {
            this.setAgyModels([]);
          }
        }
        await this.saveState();
        this.log(`${email}: removed provider ${providerId}`);
        return true;
      }
    }

    const removedAccountId = getAccountIdentity(account);
    for (const [fallbackKey, fallbackState] of this.modelScopedFallbackState.entries()) {
      if (fallbackState.activeAccountId === removedAccountId) {
        this.modelScopedFallbackState.delete(fallbackKey);
      } else if (fallbackState.stickyAccountId === removedAccountId) {
        fallbackState.stickyAccountId = undefined;
      }
    }
    const leasePrefix = `${removedAccountId}::`;
    for (const key of this.activeSwitchScopesByLease.keys()) {
      if (key.startsWith(leasePrefix)) this.activeSwitchScopesByLease.delete(key);
    }
    for (const key of this.lastSwitchScopeByAccountPool.keys()) {
      if (key.startsWith(leasePrefix)) this.lastSwitchScopeByAccountPool.delete(key);
    }

    const hadAgy =
      !providerId || providerId === ANTIGRAVITY_AGY_PROVIDER_ID
        ? account.config.credentials?.some((c) => c.provider === ANTIGRAVITY_AGY_PROVIDER_ID) ||
          account.config.provider === ANTIGRAVITY_AGY_PROVIDER_ID
        : false;
    this.accounts.splice(idx, 1);
    const configIdx = this.config.accounts.findIndex((a) => a.email === email);
    if (configIdx >= 0) this.config.accounts.splice(configIdx, 1);
    this.reconcileDynamicCatalog();

    // Fix up modelState indices that may now be stale after the splice
    for (const [, mState] of this.modelState.entries()) {
      if (mState.activeAccountIndex > idx) {
        mState.activeAccountIndex--;
      } else if (mState.activeAccountIndex === idx) {
        mState.activeAccountIndex =
          this.accounts.length > 0
            ? Math.min(mState.activeAccountIndex, this.accounts.length - 1)
            : 0;
      }
      if (mState.stickyAccountIndex !== undefined) {
        if (mState.stickyAccountIndex === idx) {
          mState.stickyAccountIndex = undefined;
        } else if (mState.stickyAccountIndex > idx) {
          mState.stickyAccountIndex--;
        }
      }
    }
    if (this.defaultIndex > idx) {
      this.defaultIndex--;
    } else if (
      this.defaultIndex >= this.accounts.length &&
      this.accounts.length > 0
    ) {
      this.defaultIndex = this.accounts.length - 1;
    }

    await removeAccountFromConfig(email);
    if (hadAgy) {
      await getAgyAccountVault().removeAccount(email).catch(() => undefined);
      if (!this.accounts.some((a) => hasCredential(a.config, ANTIGRAVITY_AGY_PROVIDER_ID))) {
        this.setAgyModels([]);
      }
    }
    await this.saveState();
    this.log(`${email}: account removed`);
    return true;
  }

  async setAccountTier(email: string, tier: string): Promise<boolean> {
    const validTiers = ["unknown", "free", "plus", "pro", "ultra"];
    if (!validTiers.includes(tier)) return false;
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) return false;
    account.config.tier = tier as AccountTier;
    const configAccount = this.config.accounts.find((a) => a.email === email);
    if (configAccount) configAccount.tier = tier as AccountTier;
    await saveAccountsConfig(this.config);
    await this.saveState();
    this.log(`${email}: tier changed to ${tier}`);
    return true;
  }

  recordProxyEvent(
    msg: string,
    level: "info" | "warn" | "error" = "info",
  ): void {
    this.pushRecentEvent("proxy", msg, level);
  }

  private log(msg: string, level: "info" | "warn" | "error" = "info"): void {
    rotatorLogger.log(level, msg);
    this.pushRecentEvent("rotator", msg, level);
  }

  private pushRecentEvent(
    source: "rotator" | "proxy",
    message: string,
    level: "info" | "warn" | "error",
  ): void {
    this.recentEvents.unshift({
      timestamp: Date.now(),
      source,
      level,
      message,
    });
    if (this.recentEvents.length > AccountRotator.RECENT_EVENT_LIMIT) {
      this.recentEvents.length = AccountRotator.RECENT_EVENT_LIMIT;
    }
  }

  public getAccountByEmail(email: string): AccountRuntime | undefined {
    return this.accounts.find((a) => a.config.email === email);
  }

  /** In-service accounts; benchmarkAccount skips providers turned off on the Models page. */
  public getBenchmarkAccounts(): AccountRuntime[] {
    return this.accounts.filter((account) => !account.disabled && !account.flagged);
  }

  private shouldUseRequestCountRotation(
    account: AccountRuntime,
    model?: string,
  ): boolean {
    if (this.isQuotaAwarePolicy()) return false;
    if (!this.config.useRequestCountRotationWhenQuotaUnknownOnly) return true;
    const modelKey = model ? this.resolvePoolKeyForModel(model) : null;
    if (!modelKey) return true;
    return this.getModelQuota(account, modelKey) < 0;
  }

  private shouldTriggerProtectivePause(reason: string): boolean {
    const lower = reason.toLowerCase();
    const severePatterns = [
      "terms of service",
      "violat",
      "suspend",
      "banned",
      "abus",
      "infring",
    ];
    return severePatterns.some((pattern) => lower.includes(pattern));
  }

  private isProtectivePauseActive(now: number): boolean {
    return this.protectivePauseUntil > now;
  }

  private getRoutingHealth(
    now: number,
    accounts: AccountStatus[],
  ): StatusResponse["routingHealth"] {
    const activeCount = accounts.filter((a) => a.status === "active").length;
    const readyCount = accounts.filter((a) => a.status === "ready").length;
    const exhaustedCount = accounts.filter(
      (a) => a.status === "exhausted",
    ).length;
    const cooldownCount = accounts.filter(
      (a) => a.status === "cooldown",
    ).length;
    const flaggedCount = accounts.filter((a) => a.status === "flagged").length;
    const disabledCount = accounts.filter(
      (a) => a.status === "disabled",
    ).length;
    const errorCount = accounts.filter((a) => a.status === "error").length;
    const busyCount = accounts.filter(
      (a) =>
        a.status !== "disabled" &&
        a.status !== "flagged" &&
        a.inFlightRequests > 0,
    ).length;
    const rawAvailableCount = this.accounts.filter(
      (a) => this.isAvailable(a, now) && !this.isDailySafetyStopped(a, now),
    ).length;
    const timedAvailableCount = this.accounts.filter((account) => {
      if (!this.isAvailable(account, now)) return false;
      if (this.isDailySafetyStopped(account, now)) return false;
      const hasTimedQuota = account.quota.some(
        (q) => q.percentRemaining !== 0 && q.timerType !== "fresh",
      );
      return hasTimedQuota || account.allowFreshWindowStartsOverride;
    }).length;
    const availableCount = this.allowFreshWindowStarts
      ? rawAvailableCount
      : timedAvailableCount;
    const shortestCooldown = accounts
      .flatMap((a) =>
        Object.values(a.cooldownsByModel).map((ts) => Math.max(0, ts - now)),
      )
      .filter((rem) => rem > 0)
      .reduce((best, rem) => (best === 0 || rem < best ? rem : best), 0);
    const pauseRemaining = Math.max(0, this.protectivePauseUntil - now);
    const freshOnlyBlocked =
      !this.allowFreshWindowStarts &&
      rawAvailableCount > 0 &&
      timedAvailableCount === 0;

    if (pauseRemaining > 0) {
      return {
        state: "paused",
        reason:
          this.protectivePauseReason ||
          "Protective pause active after provider flag",
        nextRetryIn: pauseRemaining,
        availableCount,
        readyCount,
        activeCount,
        cooldownCount,
        busyCount,
        flaggedCount,
        disabledCount,
        errorCount,
      };
    }

    if (availableCount > 0) {
      const freshPolicyNote = !this.allowFreshWindowStarts
        ? " Fresh window starts are currently disabled by the operator."
        : "";
      return {
        state: "healthy",
        reason: `Routing can serve requests.${freshPolicyNote}`,
        nextRetryIn: 0,
        availableCount,
        readyCount,
        activeCount,
        cooldownCount,
        busyCount,
        flaggedCount,
        disabledCount,
        errorCount,
      };
    }

    if (freshOnlyBlocked) {
      return {
        state: "stopped",
        reason:
          "Only fresh windows remain, and the operator toggle is preventing the rotator from opening them right now.",
        nextRetryIn: 0,
        availableCount,
        readyCount,
        activeCount,
        cooldownCount,
        busyCount,
        flaggedCount,
        disabledCount,
        errorCount,
      };
    }

    if (cooldownCount > 0) {
      return {
        state: "cooldown_wait",
        reason: "All non-quarantined accounts are cooling down",
        nextRetryIn: shortestCooldown,
        availableCount,
        readyCount,
        activeCount,
        cooldownCount,
        busyCount,
        flaggedCount,
        disabledCount,
        errorCount,
      };
    }

    if (busyCount > 0) {
      return {
        state: "busy",
        reason:
          "All available accounts are currently busy with in-flight requests",
        nextRetryIn: 0,
        availableCount,
        readyCount,
        activeCount,
        cooldownCount,
        busyCount,
        flaggedCount,
        disabledCount,
        errorCount,
      };
    }

    if (exhaustedCount > 0) {
      return {
        state: "stopped",
        reason:
          "All otherwise available accounts are stopped by local daily safety budgets until the next UTC day.",
        nextRetryIn: Math.max(0, nextUtcDayStartMs(now) - now),
        availableCount,
        readyCount,
        activeCount,
        cooldownCount,
        busyCount,
        flaggedCount,
        disabledCount,
        errorCount,
      };
    }

    return {
      state: "stopped",
      reason: !this.allowFreshWindowStarts
        ? "No timed bucket is currently routable. Fresh window starts are disabled, so the rotator is waiting for an already-running timer, cooldown recovery, or operator action."
        : "No account is currently routable. All accounts are flagged, disabled, or unavailable.",
      nextRetryIn: 0,
      availableCount,
      readyCount,
      activeCount,
      cooldownCount,
      busyCount,
      flaggedCount,
      disabledCount,
      errorCount,
    };
  }

  /**
   * Send a provider-native minimal request for a specific quota pool key on a given account.
   * Uses the cheapest model in that pool to minimise cost.
   * Applies normal error handling (markExhausted, markFlagged, markError) so the account state
   * stays consistent with regular traffic.
   */
  async kickstartTimerForAccount(
    email: string,
    quotaModelKey: string,
    refreshQuota = true,
  ): Promise<{ ok: boolean; status: number; upstreamModel: string; error?: string }> {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) {
      return { ok: false, status: 404, upstreamModel: "", error: "account not found" };
    }
    if (account.disabled || account.flagged) {
      return {
        ok: false,
        status: 409,
        upstreamModel: "",
        error: account.disabled ? "account disabled" : "account flagged",
      };
    }

    const target = this.getKickstartTarget(account, quotaModelKey);
    if (!target) {
      return {
        ok: false,
        status: 409,
        upstreamModel: "",
        error: "quota pool has no configured kickstart provider",
      };
    }
    if (this.isProviderOffForAccount(account, target.providerId)) {
      return {
        ok: false,
        status: 409,
        upstreamModel: "",
        error: "provider turned off on the Models page",
      };
    }
    if (target.providerId === DEFAULT_PROVIDER && !isGoogleKickstartEnabled()) {
      return {
        ok: false,
        status: 409,
        upstreamModel: target.upstreamModel,
        error: `Antigravity.app never sends warm-up requests; set ${GOOGLE_KICKSTART_ENV} to opt in`,
      };
    }
    if (account.quarantinedProviders?.[target.providerId]) {
      return {
        ok: false,
        status: 409,
        upstreamModel: target.upstreamModel,
        error: `${target.providerId} is quarantined by the provider`,
      };
    }
    if (account.invalidProviders?.[target.providerId]) {
      return {
        ok: false,
        status: 409,
        upstreamModel: target.upstreamModel,
        error: `${target.providerId} credential requires re-authentication`,
      };
    }
    const enabledCandidates = target.upstreamModels.filter(
      (model) => !isProviderModelOff(this, target.providerId, model),
    );
    if (enabledCandidates.length === 0) {
      return {
        ok: false,
        status: 409,
        upstreamModel: target.upstreamModel,
        error: "kickstart model turned off on the Models page",
      };
    }

    const now = Date.now();
    const runnableCandidates: string[] = [];
    let activeDenial: { until: number; status: number; reason: string } | undefined;
    for (const model of enabledCandidates) {
      const denial = this.kickstartDeniedUntil.get(`${email}\0${model}`);
      if (!denial || denial.until <= now) {
        runnableCandidates.push(model);
      } else {
        activeDenial ??= denial;
      }
    }
    if (runnableCandidates.length === 0) {
      return {
        ok: false,
        status: activeDenial?.status ?? 403,
        upstreamModel: enabledCandidates[0],
        error: activeDenial?.reason ?? "kickstart temporarily skipped after model-specific failure",
      };
    }

    try {
      await this.ensureValidTokenForProvider(account, target.providerId);
    } catch (err) {
      return {
        ok: false,
        status: 401,
        upstreamModel: "",
        error: `token refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const kickstartAdapter = target.adapter;
    const isOllamaAccount = kickstartAdapter.id === "ollama";
    const hasNativeKickstart = Boolean(kickstartAdapter.forwardKickstartRequest);
    if (!account.accessToken && !isOllamaAccount && !hasNativeKickstart) {
      return { ok: false, status: 401, upstreamModel: "", error: "no access token" };
    }

    const poolKey = target.poolKey;
    const generation = getCredentialGeneration(account, target.providerId);

    const activeCooldown = Math.max(
      account.cooldownsByModel[poolKey] ?? 0,
      account.cooldownsByModel.__default__ ?? 0,
    );
    if (activeCooldown > Date.now()) {
      return {
        ok: false,
        status: 429,
        upstreamModel: runnableCandidates[0],
        error: `quota cooldown active for ${Math.ceil((activeCooldown - Date.now()) / 1000)}s`,
      };
    }

    const label = account.config.label || account.config.email;
    let failedFrom: string | null = null;
    for (let index = 0; index < runnableCandidates.length; index++) {
      const upstreamModel = runnableCandidates[index];
      if (account.flagged || account.disabled || account.invalidProviders?.[target.providerId]) {
        return { ok: false, status: 409, upstreamModel, error: "account is no longer eligible for kickstart" };
      }
      const denialKey = `${email}\0${upstreamModel}`;
      const nextCandidate = runnableCandidates[index + 1];
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);

      let response: Response;
      if (kickstartAdapter.forwardKickstartRequest) {
        try {
          const forwarded = await kickstartAdapter.forwardKickstartRequest(
            account,
            upstreamModel,
            controller.signal,
          );
          response = forwarded.response;
        } catch (err) {
          clearTimeout(timeout);
          const msg = `kickstart network error: ${err instanceof Error ? err.message : String(err)}`;
          this.markError(account, msg);
          return { ok: false, status: 0, upstreamModel, error: msg };
        }
        clearTimeout(timeout);
      } else if (isOllamaAccount) {
        const ollamaBody: RequestBody = {
          project: "",
          model: upstreamModel,
          request: {
            messages: [{ role: "user", content: "." }],
            options: { num_predict: 1 },
            stream: false,
          },
        };
        try {
          const forwarded = await kickstartAdapter.forwardRequest(
            account,
            ollamaBody,
            {},
            controller.signal,
          );
          response = forwarded.response;
        } catch (err) {
          clearTimeout(timeout);
          const msg = `kickstart network error: ${err instanceof Error ? err.message : String(err)}`;
          this.markError(account, msg);
          return { ok: false, status: 0, upstreamModel, error: msg };
        }
        clearTimeout(timeout);
      } else {
        const body = JSON.stringify({
          project: this.getProjectIdForModel(account, poolKey),
          model: upstreamModel,
          request: {
            contents: [{ role: "user", parts: [{ text: "Hola" }] }],
          },
        });

        const endpoint = ANTIGRAVITY_ENDPOINTS[ANTIGRAVITY_ENDPOINTS.length - 1];
        const url = `${endpoint}/v1internal:streamGenerateContent?alt=sse`;
        try {
          response = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${account.accessToken}`,
              "User-Agent": QUOTA_USER_AGENT,
            },
            body,
            signal: controller.signal,
            dispatcher: getAccountProxyDispatcher(account, "google-antigravity"),
          } as RequestInitWithDispatcher);
        } catch (err) {
          clearTimeout(timeout);
          const msg = `kickstart network error: ${err instanceof Error ? err.message : String(err)}`;
          this.markError(account, msg);
          return { ok: false, status: 0, upstreamModel, error: msg };
        }
        clearTimeout(timeout);
      }

      let errorText = "";
      if (response.status === 429 || response.status === 401 || response.status === 403) {
        errorText = await response.text().catch(() => "");
      } else {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
      }

      if (account.flagged || account.disabled || account.invalidProviders?.[target.providerId] ||
          getCredentialGeneration(account, target.providerId) !== generation) {
        return { ok: false, status: 409, upstreamModel, error: "account changed during kickstart" };
      }

      if (response.status === 429) {
        this.kickstartDeniedUntil.delete(denialKey);
        const providerResourceExhausted =
          classifyRateLimitReason(errorText, response.status) === "quota-exhausted";
        const cooldownMs = providerResourceExhausted
          ? target.providerId === DEFAULT_PROVIDER || target.providerId === "openai-codex"
            ? parseRetryAfterMs(
                errorText,
                response.headers,
                RESOURCE_EXHAUSTED_FALLBACK_MS,
              )
            : RESOURCE_EXHAUSTED_FALLBACK_MS
          : Math.min(
              parseRetryAfterMs(errorText, response.headers),
              RESOURCE_EXHAUSTED_FALLBACK_MS,
            );
        this.markExhausted(account, poolKey, cooldownMs, errorText || "kickstart 429");
        this.recordProvider429(account, poolKey, cooldownMs, providerResourceExhausted);
        this.log(
          `${label} [${poolKey}]: kickstart 429 — cooldown ${cooldownMs / 1000}s`,
          "warn",
        );
        return { ok: false, status: 429, upstreamModel };
      }

      if (response.status === 401 || response.status === 403) {
        const sanction = parseAntigravityAccountSanction(target.providerId, "kickstart", response.status, errorText);
        if (sanction) {
          this.kickstartDeniedUntil.delete(denialKey);
          this.reportQuotaPollFlag(account, sanction.httpStatus, errorText, upstreamModel, target.providerId);
          await this.quarantineAccountAfterForbidden(account, sanction, target.providerId);
          return { ok: false, status: sanction.httpStatus, upstreamModel, error: antigravityQuarantineReason(sanction.operation) };
        }
        const failure = describeKickstartAuthFailure(response.status, upstreamModel, errorText);
        if (target.providerId === "openai-codex") {
          this.markProviderInvalid(account, target.providerId, failure.description);
          return { ok: false, status: response.status, upstreamModel, error: failure.description };
        }
        if (failure.accountEnforcement) {
          this.kickstartDeniedUntil.delete(denialKey);
          // Enforcement errors invalidate the provider credential, not sibling providers.
          this.reportQuotaPollFlag(account, response.status, errorText, upstreamModel, target.providerId);
          this.markProviderInvalid(account, target.providerId, failure.description);
          return { ok: false, status: response.status, upstreamModel, error: failure.description };
        }
        const reason = `kickstart temporarily skipped after model-specific ${response.status}`;
        this.kickstartDeniedUntil.set(denialKey, {
          until: Date.now() + 30 * 60 * 1000,
          status: response.status,
          reason,
        });
        if (nextCandidate) {
          failedFrom ??= `${response.status} on ${upstreamModel}`;
          this.log(
            `${label} [${poolKey}]: ${failure.description}; trying fallback ${nextCandidate}`,
            "warn",
          );
          continue;
        }
        account.lastError = failure.description;
        this.scheduleStateSave();
        this.log(`${label}: ${failure.description}; retrying kickstart after 30 minutes`, "warn");
        return { ok: false, status: response.status, upstreamModel, error: failure.description };
      }

      this.kickstartDeniedUntil.delete(denialKey);

      if (response.status === 400 || response.status === 404 || response.status >= 500) {
        const backoffMs = response.status >= 500 ? 15 * 60 * 1000 : 30 * 60 * 1000;
        const message = `kickstart ${response.status} on ${upstreamModel}`;
        this.kickstartDeniedUntil.set(denialKey, {
          until: Date.now() + backoffMs,
          status: response.status,
          reason: `kickstart temporarily skipped after ${response.status} on ${upstreamModel}`,
        });
        if (nextCandidate) {
          failedFrom ??= `${response.status} on ${upstreamModel}`;
          this.log(
            `${label} [${poolKey}]: ${message}; trying fallback ${nextCandidate}`,
            "warn",
          );
          continue;
        }
        // Model-specific upstream failures must not count toward disabling a healthy account.
        account.lastError = message;
        this.scheduleStateSave();
        this.log(
          `${label} [${poolKey}]: ${message}; retrying kickstart after ${backoffMs / 60_000} minutes`,
          "warn",
        );
        return { ok: false, status: response.status, upstreamModel, error: message };
      }

      if (response.ok) {
        this.recordRequest(account, poolKey);
        target.adapter.clearQuotaCache?.(account);
        const fallbackNote = failedFrom ? ` (fallback after ${failedFrom})` : "";
        this.log(
          `${label} [${poolKey}]: kickstart sent via ${upstreamModel}${fallbackNote} — ${refreshQuota ? "refreshing quota" : "bulk quota refresh pending"}`,
        );
        if (refreshQuota) {
          try {
            await this.pollAccountQuota(account);
          } catch {
            // non-fatal
          }
        }
      }
      return { ok: response.ok, status: response.status, upstreamModel };
    }

    return {
      ok: false,
      status: 503,
      upstreamModel: target.upstreamModel,
      error: `kickstart failed on all candidates for ${poolKey}`,
    };
  }

  /**
   * Kickstart all quota pools that are currently idle (no active timer)
   * for a given account. Deduplicates by upstream model so that pools
   * sharing the same upstream only receive one request.
   */
  async kickstartAllFreshTimers(email: string): Promise<{
    ok: boolean;
    error?: string;
    results: Array<{
      quotaPools: string[];
      upstreamModel: string;
      ok: boolean;
      status: number;
    }>;
  }> {
    const account = this.accounts.find((a) => a.config.email === email);
    if (!account) {
      return { ok: false, error: "account not found", results: [] };
    }

    const idlePools = account.quota.filter((q) => {
      if (!this.isQuotaIdleForKickstart(q)) return false;
      const target = this.getKickstartTarget(account, q.modelKey);
      if (!target) return false;
      if (target.providerId === DEFAULT_PROVIDER && !isGoogleKickstartEnabled()) return false;
      if (account.invalidProviders?.[target.providerId]) return false;
      if (this.isProviderOffForAccount(account, target.providerId)) return false;
      return true;
    });
    if (idlePools.length === 0) {
      return { ok: true, results: [] };
    }

    // Deduplicate: group quota pool keys by their upstream model
    const upstreamToQuotaPools = new Map<string, string[]>();
    for (const q of idlePools) {
      const target = this.getKickstartTarget(account, q.modelKey);
      if (!target) continue;
      const upstream = target.upstreamModel;
      const list = upstreamToQuotaPools.get(upstream) ?? [];
      list.push(q.modelKey);
      upstreamToQuotaPools.set(upstream, list);
    }

    const results: Array<{
      quotaPools: string[];
      upstreamModel: string;
      ok: boolean;
      status: number;
    }> = [];

    for (const [upstreamModel, quotaPools] of upstreamToQuotaPools) {
      // Use the primary quota pool key for this upstream (for recordRequest/markExhausted)
      const primaryQuotaKey =
        QUOTA_POOL_FOR_KICKSTART_MODEL[upstreamModel] ?? quotaPools[0];
      const result = await this.kickstartTimerForAccount(
        email,
        primaryQuotaKey,
        false,
      );
      results.push({
        quotaPools,
        upstreamModel: result.upstreamModel || upstreamModel,
        ok: result.ok,
        status: result.status,
      });
    }

    if (results.some((result) => result.ok)) {
      try {
        await this.pollAccountQuota(account);
      } catch {
        // A failed refresh must not rewrite successful kickstart results.
      }
    }

    const allOk = results.every((r) => r.ok);
    return { ok: allOk, results };
  }
}
