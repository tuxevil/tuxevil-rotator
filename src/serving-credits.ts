import type { IncomingMessage, ServerResponse } from "node:http";
import type { AccountRotator } from "./rotator.js";
import type { AccountStatus, ModelQuota, VirtualKey } from "./types.js";
import { isAdminAuthorized } from "./admin-auth.js";
import { authenticateVirtualKey, sendAuthErrorResponse } from "./key-auth.js";

export interface ServingCreditsResponse {
  credits: number;
  total: number;
  used: number;
  account: string | null;
  pool: string | null;
  resetTime: string | null;
  pools: Array<{
    modelKey: string;
    displayName?: string;
    percentRemaining: number;
    resetTime: string | null;
  }>;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100));
}

function isKeyScoped(key: VirtualKey | null): boolean {
  const models = key?.models;
  return Boolean(models && models.length > 0 && !models.includes("*"));
}

function matchesKeyScope(poolKey: string, key: VirtualKey | null): boolean {
  const models = key?.models;
  if (!models || models.length === 0 || models.includes("*")) return true;
  const normalizedPool = poolKey.toLowerCase();
  const family = normalizedPool.includes(":")
    ? normalizedPool.slice(normalizedPool.indexOf(":") + 1)
    : normalizedPool;
  return models.some((entry) => {
    const m = entry.toLowerCase();
    return (
      m === normalizedPool ||
      m.includes(family) ||
      normalizedPool.includes(m) ||
      (family === "claude" && (m.includes("claude") || (m.includes("gpt") && !m.includes("codex")))) ||
      (family === "gemini" && (m.includes("gemini") || m.includes("orchestrator")))
    );
  });
}

function pickServingAccount(
  accounts: AccountStatus[],
  requestedPool: string | null,
  key: VirtualKey | null,
): AccountStatus | null {
  const eligible = accounts.filter(
    (a) => a.status !== "disabled" && a.status !== "flagged",
  );
  if (eligible.length === 0) return null;

  const scoped = isKeyScoped(key);

  if (requestedPool) {
    if (scoped && !matchesKeyScope(requestedPool, key)) {
      return null;
    }
    const normalized = requestedPool.toLowerCase();
    const servingRequested = eligible.filter((a) =>
      a.activeForModels.some((m) => m.toLowerCase() === normalized),
    );
    if (servingRequested.length > 0) {
      return sortServingCandidates(servingRequested)[0] ?? null;
    }
    const quotaRequested = eligible.filter((a) =>
      a.quota.some((q) => q.modelKey.toLowerCase() === normalized),
    );
    if (quotaRequested.length > 0) {
      return sortServingCandidates(quotaRequested)[0] ?? null;
    }
    if (scoped) return null;
  }

  const serving = eligible.filter((a) => a.activeForModels.length > 0);
  if (serving.length > 0) {
    const scopedServing = serving.filter((a) =>
      a.activeForModels.some((m) => matchesKeyScope(m, key)),
    );
    if (scopedServing.length > 0) {
      return sortServingCandidates(scopedServing)[0] ?? null;
    }
    if (!scoped) {
      return sortServingCandidates(serving)[0] ?? null;
    }
  }

  // Fallback when no model has a pinned active account yet (e.g. cold start)
  const hasScopedQuota = (a: AccountStatus): boolean =>
    scoped
      ? a.quota.some((q) => matchesKeyScope(q.modelKey, key))
      : a.quota.length > 0;

  const readyWithQuota = eligible.filter(
    (a) => a.status === "ready" && hasScopedQuota(a),
  );
  if (readyWithQuota.length > 0) {
    return sortServingCandidates(readyWithQuota)[0] ?? null;
  }
  const anyWithQuota = eligible.filter((a) => hasScopedQuota(a));
  if (anyWithQuota.length > 0) {
    return sortServingCandidates(anyWithQuota)[0] ?? null;
  }
  return scoped ? null : (sortServingCandidates(eligible)[0] ?? null);
}

function sortServingCandidates(candidates: AccountStatus[]): AccountStatus[] {
  return [...candidates].sort((a, b) => {
    const aInFlight = (a.inFlightRequests ?? 0) > 0 ? 1 : 0;
    const bInFlight = (b.inFlightRequests ?? 0) > 0 ? 1 : 0;
    if (aInFlight !== bInFlight) return bInFlight - aInFlight;
    if ((a.lastUsed || 0) !== (b.lastUsed || 0)) {
      return (b.lastUsed || 0) - (a.lastUsed || 0);
    }
    return (b.requestsSinceRotation || 0) - (a.requestsSinceRotation || 0);
  });
}

function selectAccountQuotas(
  account: AccountStatus,
  requestedPool: string | null,
  key: VirtualKey | null,
): ModelQuota[] {
  const scoped = isKeyScoped(key);

  if (requestedPool) {
    if (scoped && !matchesKeyScope(requestedPool, key)) {
      return [];
    }
    const normalized = requestedPool.toLowerCase();
    const exact = account.quota.filter(
      (q) => q.modelKey.toLowerCase() === normalized,
    );
    if (exact.length > 0) return exact;
    if (scoped) return [];
  }

  if (account.activeForModels.length > 0) {
    const activeSet = new Set(account.activeForModels.map((m) => m.toLowerCase()));
    const activeQuotas = account.quota.filter((q) =>
      activeSet.has(q.modelKey.toLowerCase()),
    );
    if (activeQuotas.length > 0) {
      const scopedActive = activeQuotas.filter((q) => matchesKeyScope(q.modelKey, key));
      if (scopedActive.length > 0) return scopedActive;
      if (!scoped) return activeQuotas;
    }
  }

  const scopedAll = account.quota.filter((q) => matchesKeyScope(q.modelKey, key));
  return scoped ? scopedAll : (scopedAll.length > 0 ? scopedAll : account.quota);
}

export function buildServingCreditsSnapshot(
  rotator: AccountRotator,
  options: { requestedPool?: string | null; key?: VirtualKey | null } = {},
): ServingCreditsResponse {
  const status = rotator.getStatus();
  const requestedPool = options.requestedPool?.trim() || null;
  const key = options.key ?? null;
  const scoped = isKeyScoped(key);

  const account = pickServingAccount(status.accounts, requestedPool, key);
  if (!account) {
    return {
      credits: 0,
      total: 100,
      used: 0,
      account: null,
      pool: null,
      resetTime: null,
      pools: [],
    };
  }

  // Never leak the operator's upstream account email to Virtual Key callers.
  const exposedAccount = key ? null : account.email;

  const selected = selectAccountQuotas(account, requestedPool, key);
  const pools = selected
    .filter((q) => Number.isFinite(q.percentRemaining))
    .map((q) => ({
      modelKey: q.modelKey,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      percentRemaining: clampPercent(q.percentRemaining),
      resetTime: q.resetTime ?? null,
    }));

  if (pools.length === 0) {
    const fallbackPool = scoped
      ? (account.activeForModels.find((m) => matchesKeyScope(m, key)) ?? null)
      : (account.activeForModels[0] ?? null);
    return {
      credits: 0,
      total: 100,
      used: 0,
      account: exposedAccount,
      pool: fallbackPool,
      resetTime: null,
      pools: [],
    };
  }

  const avgRemaining = clampPercent(
    pools.reduce((sum, p) => sum + p.percentRemaining, 0) / pools.length,
  );
  const used = clampPercent(100 - avgRemaining);
  const earliestReset =
    pools
      .map((p) => p.resetTime)
      .filter((t): t is string => typeof t === "string" && t.length > 0)
      .sort()[0] ?? null;

  return {
    credits: avgRemaining,
    total: 100,
    used,
    account: exposedAccount,
    pool: pools.length === 1 ? pools[0].modelKey : pools.map((p) => p.modelKey).join(","),
    resetTime: earliestReset,
    pools,
  };
}

export async function serveServingCreditsApi(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
): Promise<void> {
  let key: VirtualKey | null = null;
  if (!isAdminAuthorized(req)) {
    const auth = await authenticateVirtualKey(req);
    if (!auth.authenticated) {
      sendAuthErrorResponse(res, auth);
      return;
    }
    key = auth.key;
  }

  let requestedPool: string | null = null;
  try {
    const parsedUrl = new URL(req.url || "/v1/credits", `http://${req.headers.host || "localhost"}`);
    const rawPool = parsedUrl.searchParams.get("pool")?.trim();
    const rawModel = parsedUrl.searchParams.get("model")?.trim();
    if (rawPool) {
      requestedPool = rawPool;
    } else if (rawModel) {
      requestedPool = rotator.resolveQuotaModelKeyForDisplay(rawModel);
    }
  } catch {
    requestedPool = null;
  }

  if (key && requestedPool && !matchesKeyScope(requestedPool, key)) {
    res.writeHead(403, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify({
        error: `Virtual key is not authorized for quota pool "${requestedPool}".`,
      }),
    );
    return;
  }

  const snapshot = buildServingCreditsSnapshot(rotator, { requestedPool, key });
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(snapshot));
}
