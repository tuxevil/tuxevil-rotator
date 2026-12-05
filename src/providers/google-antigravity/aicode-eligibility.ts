import { getCredentialGeneration } from "../../account-identity.js";
import { fetchWithRetry } from "../../fetch-with-retry.js";
import type { AccountAuthWarning, AccountRuntime } from "../../types.js";
import {
  AICODE_SCOPE,
  ANTIGRAVITY_CLIENT_METADATA,
  LIST_EXPERIMENTS_URL,
  LOAD_CODE_ASSIST_URL,
} from "../../types.js";
import { DEFAULT_PROVIDER, getProviderProjectId } from "../credential-helpers.js";
import { getAccountProxyDispatcher } from "../proxy-dispatcher.js";

const AICODE_ELIGIBILITY_TTL_MS = 6 * 60 * 60 * 1000;
const AICODE_ELIGIBILITY_RETRY_MS = 15 * 60 * 1000;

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

/**
 * Read a boolean experiment flag from a `listExperiments` (`{ flags }`) or
 * `fetchConfig.experimentConfig` (`{ experimentFlags }`) payload. Returns
 * null when the payload is not a flag list, false when the flag is absent.
 */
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

export async function refreshAicodeEligibilityIfNeeded(
  account: AccountRuntime,
  headers: Record<string, string>,
  isCurrentGeneration: () => boolean,
  quarantineIfSanction?: (operation: "loadCodeAssist" | "listExperiments", status: number, body: string) => Promise<boolean>,
): Promise<void> {
  if (
    !hasGoogleAntigravityCredential(account) ||
    !hasTokenScopes(account) ||
    !account.accessToken
  ) {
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
    prev.personalConsumer !== null &&
    prev.useAicodeMendel !== null &&
    prev.inferenceTrafficMigration !== undefined &&
    prev.inferenceTrafficMigration !== null &&
    prev.genericSystemPrompt !== undefined &&
    prev.genericSystemPrompt !== null;
  const ttl = isComplete ? AICODE_ELIGIBILITY_TTL_MS : AICODE_ELIGIBILITY_RETRY_MS;
  if (prev && now - prev.checkedAt < ttl) {
    return;
  }

  let personalConsumer = prev?.personalConsumer ?? null;
  let userTierId = prev?.userTierId ?? null;
  let useAicodeMendel = prev?.useAicodeMendel ?? null;
  let inferenceTrafficMigration = prev?.inferenceTrafficMigration ?? null;
  let darkLaunchAicodeQuotaStatus = prev?.darkLaunchAicodeQuotaStatus ?? null;
  let genericSystemPrompt = prev?.genericSystemPrompt ?? null;
  let gzipRequestMinBytes = prev?.gzipRequestMinBytes ?? null;
  const dispatcher = getAccountProxyDispatcher(account, DEFAULT_PROVIDER);

  if (personalConsumer === null || now - (prev?.checkedAt ?? 0) >= AICODE_ELIGIBILITY_TTL_MS) {
    try {
      const knownProject = getProviderProjectId(account.config, DEFAULT_PROVIDER);
      const lcRes = await fetchWithRetry(LOAD_CODE_ASSIST_URL, {
        method: "POST",
        headers,
        // fetchLoadCodeAssistResponse sets cloudaicompanion_project only once
        // the client knows the account's project.
        body: JSON.stringify(
          knownProject
            ? { cloudaicompanionProject: knownProject, metadata: ANTIGRAVITY_CLIENT_METADATA }
            : { metadata: ANTIGRAVITY_CLIENT_METADATA },
        ),
        timeoutMs: 8000,
        retries: 0,
        dispatcher,
      });
      if (!isCurrentGeneration()) return;
      if (lcRes.status === 403 && quarantineIfSanction) {
        const errorText = await lcRes.text().catch(() => "");
        if (!isCurrentGeneration() || await quarantineIfSanction("loadCodeAssist", lcRes.status, errorText)) return;
      }
      if (lcRes.ok) {
        const parsed = parseLoadCodeAssistPersonalConsumer(
          await lcRes.json().catch(() => null),
        );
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
  }

  if (!isCurrentGeneration()) return;
  const projectId = getProviderProjectId(account.config, DEFAULT_PROVIDER);
  if (
    projectId &&
    (useAicodeMendel === null ||
      inferenceTrafficMigration === null ||
      genericSystemPrompt === null ||
      now - (prev?.checkedAt ?? 0) >= AICODE_ELIGIBILITY_TTL_MS)
  ) {
    try {
      const expRes = await fetchWithRetry(LIST_EXPERIMENTS_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({
          project: projectId,
          metadata: ANTIGRAVITY_CLIENT_METADATA,
        }),
        timeoutMs: 8000,
        retries: 0,
        dispatcher,
      });
      if (!isCurrentGeneration()) return;
      if (expRes.status === 403 && quarantineIfSanction) {
        const errorText = await expRes.text().catch(() => "");
        if (!isCurrentGeneration() || await quarantineIfSanction("listExperiments", expRes.status, errorText)) return;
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
      }
    } catch {
      // Non-fatal: keep cached/partial value and retry on next cycle.
    }
  }

  if (!isCurrentGeneration()) return;
  account.aicodeEligibility = {
    credentialGeneration: gen,
    checkedAt: Date.now(),
    personalConsumer,
    useAicodeMendel,
    inferenceTrafficMigration,
    darkLaunchAicodeQuotaStatus,
    genericSystemPrompt,
    gzipRequestMinBytes,
    userTierId,
  };
}

export function buildAccountAuthWarning(
  account: AccountRuntime,
): AccountAuthWarning | null {
  if (
    !hasGoogleAntigravityCredential(account) ||
    account.disabled ||
    account.flagged ||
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
