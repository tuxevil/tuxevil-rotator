import { getCredentialGeneration } from "../../account-identity.js";
import { fetchWithRetry } from "../../fetch-with-retry.js";
import type { AccountAuthWarning, AccountRuntime } from "../../types.js";
import {
  AICODE_SCOPE,
  ANTIGRAVITY_ENDPOINTS,
  LIST_EXPERIMENTS_URL,
  LOAD_CODE_ASSIST_URL,
} from "../../types.js";
import { DEFAULT_PROVIDER, getProviderProjectId } from "../credential-helpers.js";
import { getAccountProxyDispatcher } from "../proxy-dispatcher.js";

const AICODE_ELIGIBILITY_TTL_MS = 5 * 60 * 1000;
const AICODE_ELIGIBILITY_RETRY_MS = 5 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasGoogleAntigravityCredential(account: AccountRuntime): boolean {
  if (account.config.credentials && account.config.credentials.length > 0) {
    return account.config.credentials.some((c) => c.provider === DEFAULT_PROVIDER);
  }
  return !account.config.provider || account.config.provider === DEFAULT_PROVIDER;
}

export function hasTokenScopes(account: AccountRuntime): boolean {
  return Array.isArray(account.tokenScopes) && account.tokenScopes.length > 0;
}

export function hasAicodeScope(account: AccountRuntime): boolean {
  return hasTokenScopes(account) && account.tokenScopes!.includes(AICODE_SCOPE);
}

export function hasMissingAicodeScope(account: AccountRuntime): boolean {
  return hasTokenScopes(account) && !account.tokenScopes!.includes(AICODE_SCOPE);
}

export function parseLoadCodeAssistPersonalConsumer(raw: unknown): {
  personalConsumer: boolean | null;
  userTierId: string | null;
} {
  if (!isRecord(raw)) {
    return { personalConsumer: null, userTierId: null };
  }
  const currentTier = isRecord(raw.currentTier) ? raw.currentTier : null;
  const paidTier = isRecord(raw.paidTier) ? raw.paidTier : null;
  const paidId = typeof paidTier?.id === "string" ? paidTier.id.trim() : "";
  const currentId = typeof currentTier?.id === "string" ? currentTier.id.trim() : "";
  const userTierId = paidId || currentId || null;

  if (raw.gcpManaged === true) {
    return { personalConsumer: false, userTierId };
  }
  if (
    /enterprise|business/i.test(currentId) ||
    /enterprise|business/i.test(paidId)
  ) {
    return { personalConsumer: false, userTierId };
  }
  if (userTierId || raw.gcpManaged === false) {
    return { personalConsumer: true, userTierId };
  }
  return { personalConsumer: null, userTierId: null };
}

export const USE_AICODE_MENDEL_FLAG = "use-aicode-mendel";
// Antigravity.app (2.34.0–2.37.0) only routes generation to AICode when this
// Mendel flag feeds SetUseAICodePredictionFlow; use-aicode-mendel only moves
// ListExperiments to fetchConfig.
export const INFERENCE_TRAFFIC_MIGRATION_FLAG = "enable-inference-traffic-migration";
export const DARK_LAUNCH_AICODE_QUOTA_STATUS_FLAG = "dark-launch-aicode-quota-status";
// Selects the antigravity_identity prompt variant in Antigravity.app.
export const GENERIC_SYSTEM_PROMPT_FLAG = "generic-system-prompt";
export const SHADOW_CALL_AICODE_MENDEL_FLAG = "shadow-call-aicode-mendel";
export const APPLY_TRAJECTORY_ACLS_FLAG = "apply-trajectory-acls";
export const ENABLE_CLEARCUT_UPLOAD_GZIP_FLAG = "enable-clearcut-upload-gzip";
export const ENFORCE_TELEMETRY_DISABLED_FLAG = "enforce-telemetry-disabled";

export function parseExperimentIds(raw: unknown): number[] | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.experimentIds)) return undefined;
  const ids = raw.experimentIds.filter(
    (entry): entry is number => typeof entry === "number" && Number.isFinite(entry),
  );
  return ids.length > 0 ? ids : undefined;
}

function resolveLoadCodeAssistUrl(): string {
  const base = ANTIGRAVITY_ENDPOINTS[0]?.replace(/\/+$/, "");
  return base ? `${base}/v1internal:loadCodeAssist` : LOAD_CODE_ASSIST_URL;
}

function resolveListExperimentsUrl(): string {
  const base = ANTIGRAVITY_ENDPOINTS[0]?.replace(/\/+$/, "");
  return base ? `${base}/v1internal:listExperiments` : LIST_EXPERIMENTS_URL;
}

function hasLoadCodeAssistProject(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  const cp = raw.cloudaicompanionProject;
  if (typeof cp === "string" && cp.trim()) return true;
  return isRecord(cp) && typeof cp.id === "string" && cp.id.trim().length > 0;
}

/**
 * Read a boolean experiment flag from a `listExperiments` (`{ flags }`) or
 * `fetchConfig.experimentConfig` (`{ experimentFlags }`) payload. Returns
 * null when the payload is not a flag list, false when the flag is absent.
 */
export function parseExplicitExperimentBoolFlag(raw: unknown, name: string): boolean | null {
  if (!isRecord(raw)) return null;
  const flags = Array.isArray(raw.flags)
    ? raw.flags
    : Array.isArray(raw.experimentFlags)
      ? raw.experimentFlags
      : null;
  if (!flags) return null;
  for (const entry of flags) {
    if (!isRecord(entry)) continue;
    if (entry.name === name && typeof entry.boolValue === "boolean") {
      return entry.boolValue;
    }
  }
  return null;
}

export function parseExperimentBoolFlag(raw: unknown, name: string): boolean | null {
  if (!isRecord(raw)) return null;
  const flags = Array.isArray(raw.flags)
    ? raw.flags
    : Array.isArray(raw.experimentFlags)
      ? raw.experimentFlags
      : null;
  if (!flags) return null;
  for (const entry of flags) {
    if (!isRecord(entry)) continue;
    if (entry.name === name && typeof entry.boolValue === "boolean") {
      return entry.boolValue;
    }
  }
  return false;
}

export function parseUseAicodeMendel(raw: unknown): boolean | null {
  return parseExperimentBoolFlag(raw, USE_AICODE_MENDEL_FLAG);
}

// codeassistclient.SetGzipRequestMinBytes: inference bodies at or above this
// size are gzip-encoded; 0 (Google's current value) disables compression.
export const GZIP_REQUEST_MIN_BYTES_FLAG = "gzip-request-min-bytes";
export const MAX_GZIP_REQUEST_MIN_BYTES = 128 * 1024 * 1024;

/** Integer value of `gzip-request-min-bytes`, or null when absent/invalid. */
export function parseGzipRequestMinBytes(raw: unknown): number | null {
  if (!isRecord(raw)) return null;
  const flags = Array.isArray(raw.flags)
    ? raw.flags
    : Array.isArray(raw.experimentFlags)
      ? raw.experimentFlags
      : null;
  if (!flags) return null;
  for (const entry of flags) {
    if (!isRecord(entry) || entry.name !== GZIP_REQUEST_MIN_BYTES_FLAG) continue;
    const value = entry.intValue ?? entry.stringValue;
    const parsed = typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
    return Math.min(parsed, MAX_GZIP_REQUEST_MIN_BYTES);
  }
  return 0;
}

export async function refreshLoadCodeAssistIfNeeded(
  account: AccountRuntime,
  headers: Record<string, string>,
  isCurrentGeneration: () => boolean,
  quarantineIfSanction?: (operation: "loadCodeAssist", status: number, body: string) => Promise<boolean>,
): Promise<void> {
  if (!hasGoogleAntigravityCredential(account) || !account.accessToken) {
    return;
  }

  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const now = Date.now();
  const prev =
    account.aicodeEligibility?.credentialGeneration === gen
      ? account.aicodeEligibility
      : undefined;

  const lastLoadAt = prev?.loadCheckedAt ?? prev?.checkedAt ?? 0;
  if (prev && prev.personalConsumer !== null && now - lastLoadAt < AICODE_ELIGIBILITY_TTL_MS) {
    return;
  }

  let personalConsumer = prev?.personalConsumer ?? null;
  let userTierId = prev?.userTierId ?? null;
  const dispatcher = getAccountProxyDispatcher(account, DEFAULT_PROVIDER);

  try {
    const knownProject = getProviderProjectId(account.config, DEFAULT_PROVIDER);
    const loadCodeAssistUrl = resolveLoadCodeAssistUrl();
    let lcRes = await fetchWithRetry(loadCodeAssistUrl, {
      method: "POST",
      headers,
      // Match agy 1.5.25 loadCodeAssistFromCCPA: first probe sends only ideType.
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      timeoutMs: 8000,
      retries: 0,
      dispatcher,
    });
    if (!isCurrentGeneration()) return;
    if (lcRes.status === 403 && quarantineIfSanction) {
      const errorText = await lcRes.text().catch(() => "");
      if (!isCurrentGeneration() || (await quarantineIfSanction("loadCodeAssist", lcRes.status, errorText))) return;
    }
    if (lcRes.ok) {
      let rawLoad: unknown = await lcRes.json().catch(() => null);
      const parsedFirst = parseLoadCodeAssistPersonalConsumer(rawLoad);
      if (!hasLoadCodeAssistProject(rawLoad) && parsedFirst.userTierId === null && knownProject) {
        lcRes = await fetchWithRetry(loadCodeAssistUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            cloudaicompanionProject: knownProject,
            metadata: { ideType: "ANTIGRAVITY" },
          }),
          timeoutMs: 8000,
          retries: 0,
          dispatcher,
        });
        if (!isCurrentGeneration()) return;
        if (lcRes.status === 403 && quarantineIfSanction) {
          const errorText = await lcRes.text().catch(() => "");
          if (!isCurrentGeneration() || (await quarantineIfSanction("loadCodeAssist", lcRes.status, errorText))) return;
        }
        if (lcRes.ok) {
          rawLoad = await lcRes.json().catch(() => rawLoad);
        }
      }
      const parsed = parseLoadCodeAssistPersonalConsumer(rawLoad);
      if (parsed.personalConsumer !== null) {
        personalConsumer = parsed.personalConsumer;
      }
      if (parsed.userTierId !== null) {
        userTierId = parsed.userTierId;
      }
    }
  } catch {
    // Non-fatal: keep cached/partial value and retry on next cycle.
  }

  if (!isCurrentGeneration()) return;
  const completedAt = Date.now();
  const base =
    account.aicodeEligibility?.credentialGeneration === gen
      ? account.aicodeEligibility
      : undefined;
  account.aicodeEligibility = {
    ...(base ?? {
      credentialGeneration: gen,
      checkedAt: completedAt,
      personalConsumer: null,
      useAicodeMendel: null,
    }),
    credentialGeneration: gen,
    checkedAt: completedAt,
    loadCheckedAt: completedAt,
    personalConsumer,
    userTierId,
  };
}

export async function refreshListExperimentsIfNeeded(
  account: AccountRuntime,
  headers: Record<string, string>,
  isCurrentGeneration: () => boolean,
  quarantineIfSanction?: (operation: "listExperiments", status: number, body: string) => Promise<boolean>,
): Promise<void> {
  if (!hasGoogleAntigravityCredential(account) || !account.accessToken) {
    return;
  }

  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const now = Date.now();
  const prev =
    account.aicodeEligibility?.credentialGeneration === gen
      ? account.aicodeEligibility
      : undefined;

  const isComplete =
    prev !== undefined &&
    prev.useAicodeMendel !== null &&
    prev.inferenceTrafficMigration !== undefined &&
    prev.inferenceTrafficMigration !== null &&
    prev.genericSystemPrompt !== undefined &&
    prev.genericSystemPrompt !== null;
  const ttl = isComplete ? AICODE_ELIGIBILITY_TTL_MS : AICODE_ELIGIBILITY_RETRY_MS;
  const lastExpAt = prev?.experimentsCheckedAt ?? prev?.checkedAt ?? 0;
  if (prev && isComplete && now - lastExpAt < ttl) {
    return;
  }

  const projectId = getProviderProjectId(account.config, DEFAULT_PROVIDER);
  if (!projectId) return;

  let useAicodeMendel = prev?.useAicodeMendel ?? null;
  let inferenceTrafficMigration = prev?.inferenceTrafficMigration ?? null;
  let darkLaunchAicodeQuotaStatus = prev?.darkLaunchAicodeQuotaStatus ?? null;
  let genericSystemPrompt = prev?.genericSystemPrompt ?? null;
  let gzipRequestMinBytes = prev?.gzipRequestMinBytes ?? null;
  let shadowCallAicodeMendel = prev?.shadowCallAicodeMendel ?? null;
  let applyTrajectoryAcls = prev?.applyTrajectoryAcls ?? null;
  let enableClearcutUploadGzip = prev?.enableClearcutUploadGzip ?? null;
  let enforceTelemetryDisabled = prev?.enforceTelemetryDisabled ?? null;
  let experimentIds = prev?.experimentIds;
  const dispatcher = getAccountProxyDispatcher(account, DEFAULT_PROVIDER);

  try {
    const expRes = await fetchWithRetry(resolveListExperimentsUrl(), {
      method: "POST",
      headers,
      // Match agy 1.5.25 ListExperiments: project only, no metadata.
      body: JSON.stringify({
        project: projectId,
      }),
      timeoutMs: 8000,
      retries: 0,
      dispatcher,
    });
    if (!isCurrentGeneration()) return;
    if (expRes.status === 403 && quarantineIfSanction) {
      const errorText = await expRes.text().catch(() => "");
      if (!isCurrentGeneration() || (await quarantineIfSanction("listExperiments", expRes.status, errorText))) return;
    }
    if (expRes.ok) {
      const raw: unknown = await expRes.json().catch(() => null);
      const mendel = parseUseAicodeMendel(raw);
      if (mendel !== null) {
        useAicodeMendel = mendel;
      }
      const migration = parseExperimentBoolFlag(raw, INFERENCE_TRAFFIC_MIGRATION_FLAG);
      if (migration !== null) {
        inferenceTrafficMigration = migration;
      }
      const darkLaunch = parseExperimentBoolFlag(raw, DARK_LAUNCH_AICODE_QUOTA_STATUS_FLAG);
      if (darkLaunch !== null) {
        darkLaunchAicodeQuotaStatus = darkLaunch;
      }
      const genericPrompt = parseExperimentBoolFlag(raw, GENERIC_SYSTEM_PROMPT_FLAG);
      if (genericPrompt !== null) {
        genericSystemPrompt = genericPrompt;
      }
      const gzipMin = parseGzipRequestMinBytes(raw);
      if (gzipMin !== null) {
        gzipRequestMinBytes = gzipMin;
      }
      const shadowMendel = parseExperimentBoolFlag(raw, SHADOW_CALL_AICODE_MENDEL_FLAG);
      if (shadowMendel !== null) {
        shadowCallAicodeMendel = shadowMendel;
      }
      const acls = parseExplicitExperimentBoolFlag(raw, APPLY_TRAJECTORY_ACLS_FLAG);
      if (acls !== null) {
        applyTrajectoryAcls = acls;
      }
      const clearcutGzip = parseExplicitExperimentBoolFlag(raw, ENABLE_CLEARCUT_UPLOAD_GZIP_FLAG);
      if (clearcutGzip !== null) {
        enableClearcutUploadGzip = clearcutGzip;
      }
      const enforceDisabled = parseExperimentBoolFlag(raw, ENFORCE_TELEMETRY_DISABLED_FLAG);
      if (enforceDisabled !== null) {
        enforceTelemetryDisabled = enforceDisabled;
      }
      const parsedIds = parseExperimentIds(raw);
      if (parsedIds) {
        experimentIds = parsedIds;
      }
    }
  } catch {
    // Non-fatal: keep cached/partial value and retry on next cycle.
  }

  if (!isCurrentGeneration()) return;
  const completedAt = Date.now();
  const base =
    account.aicodeEligibility?.credentialGeneration === gen
      ? account.aicodeEligibility
      : undefined;
  account.aicodeEligibility = {
    ...(base ?? {
      credentialGeneration: gen,
      checkedAt: completedAt,
      personalConsumer: null,
      useAicodeMendel: null,
    }),
    credentialGeneration: gen,
    checkedAt: completedAt,
    experimentsCheckedAt: completedAt,
    useAicodeMendel,
    inferenceTrafficMigration,
    darkLaunchAicodeQuotaStatus,
    genericSystemPrompt,
    gzipRequestMinBytes,
    shadowCallAicodeMendel,
    applyTrajectoryAcls,
    enableClearcutUploadGzip,
    enforceTelemetryDisabled,
    ...(experimentIds ? { experimentIds } : {}),
  };
}

export async function refreshAicodeEligibilityIfNeeded(
  account: AccountRuntime,
  headers: Record<string, string>,
  isCurrentGeneration: () => boolean,
  quarantineIfSanction?: (operation: "loadCodeAssist" | "listExperiments", status: number, body: string) => Promise<boolean>,
): Promise<void> {
  await refreshLoadCodeAssistIfNeeded(account, headers, isCurrentGeneration, quarantineIfSanction);
  if (!isCurrentGeneration() || account.flagged || account.quarantinedProviders?.[DEFAULT_PROVIDER]) return;
  await refreshListExperimentsIfNeeded(account, headers, isCurrentGeneration, quarantineIfSanction);
}

export function buildAccountAuthWarning(
  account: AccountRuntime,
): AccountAuthWarning | null {
  if (
    !hasGoogleAntigravityCredential(account) ||
    account.disabled ||
    account.flagged ||
    account.quarantinedProviders?.[DEFAULT_PROVIDER] ||
    account.invalidProviders?.[DEFAULT_PROVIDER] ||
    account.disabledProviders?.includes(DEFAULT_PROVIDER)
  ) {
    return null;
  }

  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const eligibility = account.aicodeEligibility;
  if (!eligibility || eligibility.credentialGeneration !== gen) {
    return null;
  }

  // Only warn once Google moves the account's generation to AICode
  // (enable-inference-traffic-migration); use-aicode-mendel alone does not.
  const personalConsumer = eligibility.personalConsumer === true;
  const inferenceTrafficMigration = eligibility.inferenceTrafficMigration === true;
  const missingAicodeScope = hasMissingAicodeScope(account);

  if (!personalConsumer || !inferenceTrafficMigration || !missingAicodeScope) {
    return null;
  }

  return {
    code: "missing-aicode-scope",
    message:
      "Re-authenticate required: Google moved this personal account to AICode (enable-inference-traffic-migration) and it is missing the aicode OAuth scope.",
    rules: {
      personalConsumer: true,
      inferenceTrafficMigration: true,
      missingAicodeScope: true,
    },
  };
}
