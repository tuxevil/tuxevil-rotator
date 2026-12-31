import { getAccountIdentity, getCredentialGeneration } from "../../account-identity.js";
import { fetchWithRetry, type RequestInitWithDispatcher } from "../../fetch-with-retry.js";
import {
  ANTIGRAVITY_ENDPOINTS,
  FETCH_ADMIN_CONTROLS_URL,
  FETCH_USER_INFO_URL,
  GOOGLE_USERINFO_ENDPOINTS,
  OAUTH_TOKEN_USER_AGENT,
  REQUEST_USER_AGENT,
  WRITE_TRAJECTORY_ACLS_URL,
  type AccountRuntime,
  type AntigravitySanction,
} from "../../types.js";
import { DEFAULT_PROVIDER } from "../credential-helpers.js";
import { getAccountProxyDispatcher } from "../proxy-dispatcher.js";
import { parseAntigravityAccountSanction } from "./account-sanction.js";
import { resolveAicodeMode } from "./aicode-forward.js";
import { hasMissingAicodeScope } from "./aicode-eligibility.js";
import { fetchAicodeConfig, isInAicodeScopeCooldown, resolveAicodeEndpoint } from "./aicode.js";
import { emitAgyStartupTelemetryOnce, isLoopbackUrl } from "./agy-clearcut.js";
import {
  hasAgyTrajectoryAclsWritten,
  markAgyTrajectoryAclsWritten,
} from "./agy-conversation.js";

export const AGY_SESSION_TTL_MS = 5 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveAntigravityRpcUrl(
  action: "fetchAdminControls" | "fetchUserInfo" | "writeTrajectoryAcls",
  endpointOverride?: string,
): string {
  const base = (endpointOverride ?? ANTIGRAVITY_ENDPOINTS[0])?.replace(/\/+$/, "");
  if (base) return `${base}/v1internal:${action}`;
  switch (action) {
    case "fetchAdminControls":
      return FETCH_ADMIN_CONTROLS_URL;
    case "fetchUserInfo":
      return FETCH_USER_INFO_URL;
    case "writeTrajectoryAcls":
      return WRITE_TRAJECTORY_ACLS_URL;
  }
}

/**
 * Strict Antigravity CCPA wire header allowlist (twin to `ccpahttp` +
 * `codeassistclient.setHeaders`): never leak third-party SDK or proxy headers.
 */
export function buildAntigravityWireHeaders(
  account: AccountRuntime,
  originalHeaders: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${account.accessToken ?? ""}`,
    "User-Agent": REQUEST_USER_AGENT,
  };
  let requestReason = "";
  for (const [key, value] of Object.entries(originalHeaders)) {
    const lower = key.toLowerCase();
    if (lower === "x-goog-request-reason" && typeof value === "string" && value.trim()) {
      requestReason = value.trim();
    }
  }
  requestReason ||= process.env.GOOG_REQUEST_REASON?.trim() || "";
  // Never default to the account projectId or forward caller X-Goog-User-Project:
  // Antigravity.app only sends X-Goog-User-Project when AICODE_DEV_PROJECT is set,
  // and Google-managed Antigravity projects answer 403 PERMISSION_DENIED.
  const userProjectHeader =
    process.env.AICODE_DEV_PROJECT?.trim() ||
    process.env.GOOG_USER_PROJECT?.trim() ||
    "";
  if (requestReason) {
    headers["X-Goog-Request-Reason"] = requestReason;
  }
  if (userProjectHeader) {
    headers["X-Goog-User-Project"] = userProjectHeader;
  }
  return headers;
}

function ensureSessionState(account: AccountRuntime): NonNullable<AccountRuntime["agySession"]> {
  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  if (!account.agySession || account.agySession.credentialGeneration !== gen) {
    account.agySession = {
      credentialGeneration: gen,
      checkedAt: 0,
    };
  }
  return account.agySession;
}

export function isAgySessionFresh(account: AccountRuntime, now = Date.now()): boolean {
  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const session = account.agySession;
  if (!session || session.credentialGeneration !== gen) return false;
  return session.checkedAt > 0 && now - session.checkedAt < AGY_SESSION_TTL_MS;
}

export async function fetchOAuthUserInfo(
  account: AccountRuntime,
  isCurrentGeneration: () => boolean,
  now = Date.now(),
): Promise<void> {
  if (!account.accessToken) return;
  const userInfoUrl = GOOGLE_USERINFO_ENDPOINTS[0] || "https://www.googleapis.com/oauth2/v2/userinfo";
  if (isLoopbackUrl(ANTIGRAVITY_ENDPOINTS[0]) && !isLoopbackUrl(userInfoUrl)) {
    return;
  }
  const session = ensureSessionState(account);
  if (session.userInfoCheckedAt && now - session.userInfoCheckedAt < AGY_SESSION_TTL_MS) {
    return;
  }

  try {
    const res = await fetchWithRetry(userInfoUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${account.accessToken}`,
        "User-Agent": OAUTH_TOKEN_USER_AGENT,
        "Accept-Encoding": "gzip",
      },
      timeoutMs: 8000,
      retries: 0,
      dispatcher: getAccountProxyDispatcher(account, DEFAULT_PROVIDER),
    } as RequestInitWithDispatcher);
    if (!isCurrentGeneration()) return;
    if (res.ok) {
      const raw: unknown = await res.json().catch(() => null);
      if (!isCurrentGeneration()) return;
      const state = ensureSessionState(account);
      state.userInfoCheckedAt = Date.now();
      if (isRecord(raw)) {
        state.userInfo = {
          ...(typeof raw.id === "string" && raw.id.trim() ? { id: raw.id.trim() } : {}),
          ...(typeof raw.email === "string" && raw.email.trim() ? { email: raw.email.trim() } : {}),
        };
      }
    } else {
      await res.body?.cancel().catch(() => undefined);
    }
  } catch {
    // Non-fatal: keep existing userInfo and retry next cycle.
  }
}

export async function fetchAdminControls(
  account: AccountRuntime,
  projectId: string | undefined,
  headers: Record<string, string>,
  isCurrentGeneration: () => boolean,
  quarantineIfSanction?: (
    operation: AntigravitySanction["operation"],
    status: number,
    body: string,
  ) => Promise<boolean>,
): Promise<void> {
  if (!account.accessToken || !projectId) return;
  try {
    const res = await fetchWithRetry(resolveAntigravityRpcUrl("fetchAdminControls"), {
      method: "POST",
      headers,
      body: JSON.stringify({ project: projectId }),
      timeoutMs: 8000,
      retries: 0,
      dispatcher: getAccountProxyDispatcher(account, DEFAULT_PROVIDER),
    } as RequestInitWithDispatcher);
    if (!isCurrentGeneration()) return;
    if (res.status === 403 && quarantineIfSanction) {
      const errorText = await res.text().catch(() => "");
      if (!isCurrentGeneration() || (await quarantineIfSanction("fetchAdminControls", res.status, errorText))) {
        return;
      }
    } else if (res.ok) {
      const raw: unknown = await res.json().catch(() => null);
      if (!isCurrentGeneration()) return;
      const state = ensureSessionState(account);
      if (isRecord(raw) && typeof raw.disableTelemetry === "boolean") {
        state.disableTelemetry = raw.disableTelemetry;
      }
    } else {
      await res.body?.cancel().catch(() => undefined);
    }
  } catch {
    // Non-fatal
  }
}

export async function fetchAntigravityUserInfo(
  account: AccountRuntime,
  projectId: string | undefined,
  headers: Record<string, string>,
  isCurrentGeneration: () => boolean,
  quarantineIfSanction?: (
    operation: AntigravitySanction["operation"],
    status: number,
    body: string,
  ) => Promise<boolean>,
): Promise<void> {
  if (!account.accessToken || !projectId) return;
  try {
    const res = await fetchWithRetry(resolveAntigravityRpcUrl("fetchUserInfo"), {
      method: "POST",
      headers,
      body: JSON.stringify({ project: projectId }),
      timeoutMs: 8000,
      retries: 0,
      dispatcher: getAccountProxyDispatcher(account, DEFAULT_PROVIDER),
    } as RequestInitWithDispatcher);
    if (!isCurrentGeneration()) return;
    if (res.status === 403 && quarantineIfSanction) {
      const errorText = await res.text().catch(() => "");
      if (!isCurrentGeneration() || (await quarantineIfSanction("fetchUserInfo", res.status, errorText))) {
        return;
      }
    } else if (res.ok) {
      const raw: unknown = await res.json().catch(() => null);
      if (!isCurrentGeneration()) return;
      const state = ensureSessionState(account);
      if (isRecord(raw)) {
        if (typeof raw.regionCode === "string" && raw.regionCode.trim()) {
          state.regionCode = raw.regionCode.trim();
        }
        if (isRecord(raw.userSettings)) {
          state.userSettings = {
            ...(typeof raw.userSettings.telemetryEnabled === "boolean"
              ? { telemetryEnabled: raw.userSettings.telemetryEnabled }
              : {}),
            ...(typeof raw.userSettings.userDataCollectionForceDisabled === "boolean"
              ? { userDataCollectionForceDisabled: raw.userSettings.userDataCollectionForceDisabled }
              : {}),
            ...(typeof raw.userSettings.consumerTermsAccepted === "boolean"
              ? { consumerTermsAccepted: raw.userSettings.consumerTermsAccepted }
              : {}),
            ...(typeof raw.userSettings.gcpTermsAccepted === "boolean"
              ? { gcpTermsAccepted: raw.userSettings.gcpTermsAccepted }
              : {}),
          };
        }
      }
    } else {
      await res.body?.cancel().catch(() => undefined);
    }
  } catch {
    // Non-fatal
  }
}

export async function maybeShadowFetchAicodeConfig(
  account: AccountRuntime,
  isCurrentGeneration: () => boolean,
): Promise<void> {
  if (!account.accessToken) return;
  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const elig =
    account.aicodeEligibility?.credentialGeneration === gen
      ? account.aicodeEligibility
      : undefined;
  const shouldShadow =
    elig?.shadowCallAicodeMendel === true ||
    elig?.useAicodeMendel === true ||
    resolveAicodeMode() === "on";
  if (!shouldShadow) return;
  if (hasMissingAicodeScope(account) || isInAicodeScopeCooldown(account)) return;
  if (isLoopbackUrl(ANTIGRAVITY_ENDPOINTS[0]) && !isLoopbackUrl(resolveAicodeEndpoint())) {
    return;
  }
  await fetchAicodeConfig(account, {}).catch(() => null);
  if (!isCurrentGeneration()) return;
}

export async function completeAgySessionCycle(
  account: AccountRuntime,
  isCurrentGeneration: () => boolean,
): Promise<void> {
  if (!isCurrentGeneration() || account.flagged || account.quarantinedProviders?.[DEFAULT_PROVIDER]) return;
  const state = ensureSessionState(account);
  state.checkedAt = Date.now();
  await emitAgyStartupTelemetryOnce(account);
}

const inFlightTrajectoryAcls = new Map<string, Promise<void>>();

export async function ensureAgyTrajectoryAcls(
  account: AccountRuntime,
  trajectoryId: string,
  originalHeaders: Record<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  if (!account.accessToken || !trajectoryId) return;
  if (hasAgyTrajectoryAclsWritten(trajectoryId)) return;

  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const elig =
    account.aicodeEligibility?.credentialGeneration === gen
      ? account.aicodeEligibility
      : undefined;
  if (elig?.applyTrajectoryAcls === false) return;

  const existing = inFlightTrajectoryAcls.get(trajectoryId);
  if (existing) {
    await existing;
    return;
  }

  const flight = (async () => {
    const headers = buildAntigravityWireHeaders(account, originalHeaders);
    const dispatcher = getAccountProxyDispatcher(account, DEFAULT_PROVIDER);
    const body = JSON.stringify({ trajectoryId });

    for (let index = 0; index < ANTIGRAVITY_ENDPOINTS.length; index++) {
      const endpoint = ANTIGRAVITY_ENDPOINTS[index];
      try {
        const res = await fetchWithRetry(
          resolveAntigravityRpcUrl("writeTrajectoryAcls", endpoint),
          {
            method: "POST",
            headers,
            body,
            signal,
            timeoutMs: 8000,
            retries: 0,
            dispatcher,
          } as RequestInitWithDispatcher,
        );
        if (res.status === 404 && index < ANTIGRAVITY_ENDPOINTS.length - 1) {
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        if (res.ok) {
          await res.body?.cancel().catch(() => undefined);
          markAgyTrajectoryAclsWritten(trajectoryId);
          return;
        }
        const errorText = await res.text().catch(() => "");
        if (
          res.status === 403 &&
          parseAntigravityAccountSanction(DEFAULT_PROVIDER, "writeTrajectoryAcls", 403, errorText)
        ) {
          // Let the imminent streamGenerateContent call surface the official 403
          // through classifyUpstreamResponse / handleUpstreamAccountAction.
          markAgyTrajectoryAclsWritten(trajectoryId);
          return;
        }
        if (res.status >= 400 && res.status < 500) {
          markAgyTrajectoryAclsWritten(trajectoryId);
        }
        return;
      } catch (err) {
        if (signal?.aborted) throw err;
        if (index < ANTIGRAVITY_ENDPOINTS.length - 1) continue;
        return;
      }
    }
  })().finally(() => {
    inFlightTrajectoryAcls.delete(trajectoryId);
  });

  inFlightTrajectoryAcls.set(trajectoryId, flight);
  await flight;
}

const inFlightPreflightSessions = new Map<string, Promise<void>>();

export async function runCoalescedAgyPreflight(
  account: AccountRuntime,
  runner: () => Promise<void>,
): Promise<void> {
  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const key = `${getAccountIdentity(account)}:${gen}`;
  const existing = inFlightPreflightSessions.get(key);
  if (existing) {
    await existing;
    return;
  }
  const promise = runner().finally(() => {
    inFlightPreflightSessions.delete(key);
  });
  inFlightPreflightSessions.set(key, promise);
  await promise;
}
