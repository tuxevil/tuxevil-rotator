// Quota & model discovery for Antigravity AGY (`antigravity-agy`).
// Queries Antigravity's own `language_server` (`GetAuthStatus`,
// `GetAvailableModels`, `RetrieveUserQuotaSummary`), with an optional fallback
// parser for `agy usage --json` (exact port of cc-switch's subscription_agy.rs).

import { getAccountIdentity } from "../../account-identity.js";
import { observeQuota } from "../../quota-observation.js";
import { resolveQuotaSummaryResetTime } from "../../quota-reset.js";
import type { AccountRuntime, AntigravitySanction, ModelQuota, QuotaWindow } from "../../types.js";
import type { QuotaFetchContext } from "../adapter.js";
import { formatQuotaResetRemaining, sortQuotaPools } from "../credential-helpers.js";
import { parseAntigravityAccountSanction } from "../google-antigravity/account-sanction.js";
import {
  AGY_QUOTA_POOL_CLAUDE,
  AGY_QUOTA_POOL_GEMINI,
  agyModelCatalog,
  extractModelsFromGetAvailableModelsResponse,
} from "./catalog.js";
import { ANTIGRAVITY_AGY_PROVIDER_ID } from "./identity.js";
import {
  AgyRpcError,
  getAuthStatus,
  getAvailableModels,
  getUserStatus,
  isAgyAuthExpiredError,
  retrieveUserQuotaSummary,
  type LsRetrieveUserQuotaSummaryResponse,
} from "./ls-client.js";
import { getAgyLanguageServerManager } from "./ls-manager.js";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface RawBucket {
  id?: string;
  displayName?: string;
  description?: string;
  window?: string;
  remainingFraction?: number;
  resetTime?: string;
  disabled?: boolean;
}

interface RawGroup {
  name?: string;
  description?: string;
  buckets: RawBucket[];
}

function classifyPoolForGroup(group: RawGroup): {
  modelKey: string;
  displayName: string;
} {
  const nameLower = (group.name ?? "").trim().toLowerCase();
  const bucketIds = group.buckets.map((b) => (b.id ?? "").toLowerCase());
  const isClaude =
    nameLower.includes("claude") ||
    nameLower.includes("gpt") ||
    bucketIds.some((id) => id.startsWith("3p-") || id.startsWith("claude-"));
  if (isClaude) {
    return {
      modelKey: AGY_QUOTA_POOL_CLAUDE,
      displayName: group.name?.trim() || "AGY Claude / GPT",
    };
  }
  return {
    modelKey: AGY_QUOTA_POOL_GEMINI,
    displayName: group.name?.trim() || "AGY Gemini",
  };
}

function resolveWindowKey(bucket: RawBucket, now: number): string {
  const explicit = bucket.window?.trim().toLowerCase();
  if (explicit) return explicit;
  const fromId = bucket.id
    ?.trim()
    .toLowerCase()
    .match(/(?:^|-)(weekly|daily|monthly|\d+[smhdw])$/)?.[1];
  if (fromId) return fromId;
  if (bucket.resetTime) {
    const resetMs = Date.parse(bucket.resetTime);
    if (Number.isFinite(resetMs) && resetMs > now) {
      return resetMs - now < SIX_HOURS_MS ? "5h" : "weekly";
    }
  }
  return "weekly";
}

function parseWindowDurationMs(
  windowKey: string,
  resetTime: string | null,
  now: number,
): number | undefined {
  const lower = windowKey.trim().toLowerCase();
  if (lower === "5h") return 5 * 3600_000;
  if (lower === "daily" || lower === "1d") return DAY_MS;
  if (lower === "weekly" || lower === "7d") return 7 * DAY_MS;
  if (lower === "monthly" || lower === "30d") return 30 * DAY_MS;
  const match = lower.match(/^(\d+)\s*([smhdw])$/);
  if (match) {
    const val = Number(match[1]);
    const mult =
      match[2] === "s"
        ? 1000
        : match[2] === "m"
          ? 60_000
          : match[2] === "h"
            ? 3600_000
            : match[2] === "d"
              ? DAY_MS
              : 7 * DAY_MS;
    return val * mult;
  }
  if (resetTime) {
    const resetMs = Date.parse(resetTime);
    if (Number.isFinite(resetMs) && resetMs > now) return resetMs - now;
  }
  return undefined;
}

function formatWindowLabel(windowKey: string, bucketDisplayName?: string): string {
  const lower = windowKey.trim().toLowerCase();
  if (lower === "5h") return "5h limit";
  if (lower === "daily" || lower === "1d") return "Daily limit";
  if (lower === "weekly" || lower === "7d") return "Weekly limit";
  if (lower === "monthly") return "Monthly limit";
  if (/^\d+[smhdw]$/.test(lower)) return `${lower} limit`;
  return bucketDisplayName?.trim() || windowKey;
}

function classifyTimerType(
  windowKey: string,
  durationMs: number | undefined,
  active: boolean,
): ModelQuota["timerType"] {
  if (!active) return "fresh";
  const lower = windowKey.trim().toLowerCase();
  if (lower === "5h") return "5h";
  if (lower === "weekly" || lower === "7d") return "7d";
  if (lower === "monthly") return "monthly";
  if (durationMs !== undefined && durationMs <= SIX_HOURS_MS) return "5h";
  return "7d";
}

function buildRowsFromGroups(groups: RawGroup[], now = Date.now()): ModelQuota[] {
  const byPool = new Map<string, { displayName: string; description?: string; windows: QuotaWindow[] }>();

  for (const group of groups) {
    if (!group.buckets.length) continue;
    const { modelKey, displayName } = classifyPoolForGroup(group);
    const entry = byPool.get(modelKey) ?? {
      displayName,
      ...(group.description ? { description: group.description } : {}),
      windows: [],
    };

    for (const bucket of group.buckets) {
      if (typeof bucket.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) {
        continue;
      }
      const clamped = Math.max(0, Math.min(1, bucket.remainingFraction));
      const percentRemaining = Math.round(clamped * 100);
      const resetTime = bucket.resetTime?.trim() || null;
      const windowKey = resolveWindowKey(bucket, now);
      const durationMs = parseWindowDurationMs(windowKey, resetTime, now);
      const active = percentRemaining < 100 || Boolean(resetTime);

      entry.windows.push({
        id: bucket.id || `${modelKey}-${windowKey}`,
        window: windowKey,
        label: formatWindowLabel(windowKey, bucket.displayName),
        percentRemaining,
        resetTime,
        ...(durationMs !== undefined ? { durationMs } : {}),
        active,
        ...(bucket.description ? { description: bucket.description } : {}),
        ...(bucket.disabled !== undefined ? { disabled: bucket.disabled } : {}),
      });
    }

    if (entry.windows.length > 0) {
      byPool.set(modelKey, entry);
    }
  }

  const rows: ModelQuota[] = [];
  for (const [modelKey, info] of byPool.entries()) {
    const windows = info.windows;
    const dominant = windows.reduce((best, w) => {
      if (w.percentRemaining < best.percentRemaining) return w;
      if (w.percentRemaining > best.percentRemaining) return best;
      if (w.percentRemaining === 0 && best.percentRemaining === 0) {
        const wReset = w.resetTime ? Date.parse(w.resetTime) : -Infinity;
        const bestReset = best.resetTime ? Date.parse(best.resetTime) : -Infinity;
        if (Number.isFinite(wReset) && Number.isFinite(bestReset) && wReset !== bestReset) {
          return wReset > bestReset ? w : best;
        }
        return (w.durationMs ?? -Infinity) > (best.durationMs ?? -Infinity) ? w : best;
      }
      if (w.active !== best.active) return w.active ? w : best;
      return (w.durationMs ?? Infinity) < (best.durationMs ?? Infinity) ? w : best;
    }, windows[0]);

    const summaryReset = resolveQuotaSummaryResetTime(windows);

    const timerType = classifyTimerType(
      dominant.window,
      dominant.durationMs,
      windows.some((w) => w.active),
    );

    const row: ModelQuota = {
      modelKey,
      displayName: info.displayName,
      providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
      windows,
      ...(info.description ? { groupDescription: info.description } : {}),
      percentRemaining: dominant.percentRemaining,
      resetTime: summaryReset,
      timerType,
    };
    row.observation = observeQuota(row, now, "derived", "reported");
    rows.push(row);
  }

  return rows;
}

export function parseRetrieveUserQuotaSummary(
  raw: LsRetrieveUserQuotaSummaryResponse,
  now = Date.now(),
): ModelQuota[] {
  const resp = raw.response;
  if (!resp) return [];
  const groups: RawGroup[] = [];

  if (Array.isArray(resp.groups) && resp.groups.length > 0) {
    for (const g of resp.groups) {
      const buckets: RawBucket[] = (g.buckets ?? []).map((b) => ({
        id: b.bucketId,
        displayName: b.displayName,
        description: b.description,
        window: b.window,
        remainingFraction: b.remainingFraction,
        resetTime: b.resetTime,
        disabled: b.disabled,
      }));
      groups.push({ name: g.displayName, description: g.description, buckets });
    }
  } else if (Array.isArray(resp.buckets) && resp.buckets.length > 0) {
    const geminiBuckets: RawBucket[] = [];
    const claudeBuckets: RawBucket[] = [];
    for (const b of resp.buckets) {
      const item: RawBucket = {
        id: b.bucketId,
        displayName: b.displayName,
        description: b.description,
        window: b.window,
        remainingFraction: b.remainingFraction,
        resetTime: b.resetTime,
        disabled: b.disabled,
      };
      if ((b.bucketId ?? "").toLowerCase().startsWith("3p-")) {
        claudeBuckets.push(item);
      } else {
        geminiBuckets.push(item);
      }
    }
    if (geminiBuckets.length) groups.push({ name: "Gemini Models", buckets: geminiBuckets });
    if (claudeBuckets.length) groups.push({ name: "Claude and GPT models", buckets: claudeBuckets });
  }

  return buildRowsFromGroups(groups, now);
}

/**
 * Exact port of cc-switch's `subscription_agy.rs` `/usage --output-format json` parser.
 */
export function parseAgyUsageCliOutput(stdout: string, now = Date.now()): ModelQuota[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const obj = parsed as {
    status?: unknown;
    command?: {
      data?: {
        groups?: Array<{
          name?: unknown;
          description?: unknown;
          buckets?: Array<{
            id?: unknown;
            window?: unknown;
            remaining_fraction?: unknown;
            reset_time?: unknown;
          }>;
        }>;
      };
    };
  };
  if (obj.status !== "SUCCESS") return [];
  const rawGroups = obj.command?.data?.groups;
  if (!Array.isArray(rawGroups)) return [];

  const groups: RawGroup[] = rawGroups.map((g) => ({
    name: typeof g.name === "string" ? g.name : undefined,
    description: typeof g.description === "string" ? g.description : undefined,
    buckets: Array.isArray(g.buckets)
      ? g.buckets.map((b) => ({
          id: typeof b.id === "string" ? b.id : undefined,
          window: typeof b.window === "string" ? b.window : undefined,
          remainingFraction:
            typeof b.remaining_fraction === "number" ? b.remaining_fraction : undefined,
          resetTime: typeof b.reset_time === "string" ? b.reset_time : undefined,
        }))
      : [],
  }));

  return buildRowsFromGroups(groups, now);
}

function inferTierFromAuthStatus(
  licenseType?: string,
): AccountRuntime["config"]["tier"] | undefined {
  if (!licenseType) return undefined;
  const lower = licenseType.toLowerCase();
  if (lower.includes("ultra")) return "ultra";
  if (lower.includes("pro")) return "pro";
  if (lower.includes("plus")) return "plus";
  if (lower.includes("free") || lower.includes("consumer")) return "free";
  return undefined;
}

function applyQuotaSummaryRows(
  account: AccountRuntime,
  quotaRes: LsRetrieveUserQuotaSummaryResponse | null | undefined,
): void {
  if (!quotaRes) return;
  const rows = parseRetrieveUserQuotaSummary(quotaRes);
  if (rows.length === 0) return;
  const other = (account.quota ?? []).filter(
    (q) => q.providerId !== ANTIGRAVITY_AGY_PROVIDER_ID,
  );
  account.quota = sortQuotaPools([...other, ...rows]);
  account.lastPollByProvider ??= {};
  account.lastPollByProvider[ANTIGRAVITY_AGY_PROVIDER_ID] = rows
    .map((q) => {
      const remain = q.resetTime ? formatQuotaResetRemaining(q.resetTime) : "no_reset";
      return `[${q.modelKey}: ${q.timerType} ${q.percentRemaining}% in ${remain}]`;
    })
    .join(" | ");
  account.lastQuotaPoll = Date.now();
}

export async function fetchAgyQuota(
  account: AccountRuntime,
  ctx: QuotaFetchContext,
): Promise<void> {
  const lsManager = getAgyLanguageServerManager();
  const accountId = getAccountIdentity(account);
  const quotaOnly =
    ctx.refreshMode === "quota-only" &&
    account.lastQuotaPoll > 0 &&
    agyModelCatalog.getModelIds().length > 0 &&
    agyModelCatalog.hasAccountOwnership(accountId);
  const forceRefresh = ctx.forceRefresh === true;
  try {
    await lsManager.withHandle(account, async (handle) => {
      if (quotaOnly) {
        // Mirror agy CLI active-turn refresh: poll RetrieveUserQuotaSummary only.
        const quotaRes = await retrieveUserQuotaSummary(handle, forceRefresh);
        applyQuotaSummaryRows(account, quotaRes);
        return;
      }

      const auth = await getAuthStatus(handle);
      const authResult = auth.authResult;
      if (authResult) {
        if (authResult.tosViolation) {
          if (ctx.quarantineAccountAfterForbidden) {
            await ctx.quarantineAccountAfterForbidden(account, {
              operation: "fetchQuotaStatus",
              httpStatus: 403,
              googleStatus: "PERMISSION_DENIED",
              googleReason: "TOS_VIOLATION",
            }, ANTIGRAVITY_AGY_PROVIDER_ID);
          } else {
            ctx.markProviderInvalid?.(
              account,
              ANTIGRAVITY_AGY_PROVIDER_ID,
              authResult.tosViolation.message ||
                "TOS_VIOLATION: Antigravity AGY disabled this account for Terms of Service violation",
            );
          }
          return;
        }
        if (authResult.verificationRequired) {
          ctx.markProviderInvalid?.(
            account,
            ANTIGRAVITY_AGY_PROVIDER_ID,
            `VALIDATION_REQUIRED: ${authResult.verificationRequired.message || "Verify your account to continue"}`,
          );
          return;
        }
        if (authResult.ineligible) {
          const reason = authResult.ineligible.reason ?? "";
          const message = authResult.ineligible.message || "Antigravity AGY account ineligible";
          const sanction: AntigravitySanction | null =
            reason.toUpperCase() === "TOS_VIOLATION"
              ? {
                  operation: "fetchQuotaStatus",
                  httpStatus: 403,
                  googleStatus: "PERMISSION_DENIED",
                  googleReason: "TOS_VIOLATION",
                }
              : parseAntigravityAccountSanction(ANTIGRAVITY_AGY_PROVIDER_ID, "fetchQuotaStatus", 403, message);
          if (sanction && ctx.quarantineAccountAfterForbidden) {
            await ctx.quarantineAccountAfterForbidden(account, sanction, ANTIGRAVITY_AGY_PROVIDER_ID);
            return;
          }
          if (authResult.hasValidAuth === false || sanction) {
            ctx.markProviderInvalid?.(account, ANTIGRAVITY_AGY_PROVIDER_ID, message);
            return;
          }
        }
        if (authResult.hasValidAuth !== true || authResult.headlessAuthRequired) {
          lsManager.recycleWorkerHandle(handle.accountId, handle, "auth expired");
          ctx.markProviderInvalid?.(
            account,
            ANTIGRAVITY_AGY_PROVIDER_ID,
            authResult.uiMessage ||
              authResult.generalError?.message ||
              "Antigravity AGY authentication expired; re-login required",
          );
          return;
        }
      }

      const swallowNonAuthError = (err: unknown): null => {
        if (
          err instanceof AgyRpcError &&
          (err.httpStatus === 401 || isAgyAuthExpiredError(err.message, err.connectCode))
        ) {
          throw err;
        }
        return null;
      };

      const [userStatusRes, modelsRes, quotaRes] = await Promise.all([
        getUserStatus(handle).catch(swallowNonAuthError),
        getAvailableModels(handle, forceRefresh).catch(swallowNonAuthError),
        retrieveUserQuotaSummary(handle, forceRefresh),
      ]);

      const userStatusError = userStatusRes?.userStatus?.cascadeModelConfigData?.errorMessage;
      if (isAgyAuthExpiredError(userStatusError)) {
        lsManager.recycleWorkerHandle(handle.accountId, handle, "auth expired");
        ctx.markProviderInvalid?.(
          account,
          ANTIGRAVITY_AGY_PROVIDER_ID,
          `Antigravity AGY authentication expired (${userStatusError}); re-login required`,
        );
        return;
      }

      const rawTier =
        authResult?.licenseType ||
        userStatusRes?.userStatus?.planStatus?.planInfo?.teamsTier ||
        userStatusRes?.userStatus?.planStatus?.planInfo?.planName;
      const tier = inferTierFromAuthStatus(rawTier);
      if (tier) {
        account.config.tier = tier;
        account.config.type =
          tier === "pro" || tier === "ultra" || tier === "plus" ? "pro" : "free";
      }

      if (modelsRes) {
        const entries = extractModelsFromGetAvailableModelsResponse(modelsRes);
        if (entries.length > 0) {
          agyModelCatalog.updateModels(entries);
          agyModelCatalog.setAccountModels(accountId, entries);
        }
      }

      applyQuotaSummaryRows(account, quotaRes);
    });
  } catch (err) {
    if (err instanceof AgyRpcError) {
      if (err.httpStatus === 403 && ctx.quarantineAccountAfterForbidden) {
        const sanction = parseAntigravityAccountSanction(
          ANTIGRAVITY_AGY_PROVIDER_ID,
          "fetchQuotaStatus",
          403,
          err.rawBody || err.message,
        );
        if (sanction) {
          await ctx.quarantineAccountAfterForbidden(account, sanction, ANTIGRAVITY_AGY_PROVIDER_ID);
          return;
        }
      }
      if (
        err.httpStatus === 401 ||
        err.httpStatus === 403 ||
        isAgyAuthExpiredError(err.message, err.connectCode)
      ) {
        lsManager.invalidateAccountWorker(account, "auth expired");
        ctx.markProviderInvalid?.(
          account,
          ANTIGRAVITY_AGY_PROVIDER_ID,
          isAgyAuthExpiredError(err.message, err.connectCode)
            ? `Antigravity AGY authentication expired (${err.message}); re-login required`
            : `Antigravity AGY returned ${err.connectCode}: ${err.message}`,
        );
        return;
      }
      if (err.httpStatus === 429 || err.httpStatus >= 500) {
        ctx.setProviderCooldown?.(account, ANTIGRAVITY_AGY_PROVIDER_ID, 60_000);
        return;
      }
    }
    ctx.log(
      `[antigravity-agy] Quota poll failed for ${account.config.email}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
