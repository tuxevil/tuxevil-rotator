// Operator action items, each with the action that resolves it.

import type { DashboardOverview, DashboardRoutingDiagnostics } from "../../dashboard-types.js";
import { errorHint, providerLabel, type Tone } from "./status.js";

export type AttentionAction =
  | { kind: "open-account"; email: string }
  | { kind: "enable"; email: string }
  | { kind: "restore"; email: string }
  | { kind: "disable"; email: string }
  | { kind: "reset-breaker"; model?: string }
  | { kind: "open-model"; model: string };

export type AttentionSeverity = "critical" | "warning" | "info";

export interface AttentionItem {
  id: string;
  severity: AttentionSeverity;
  title: string;
  detail: string;
  hint?: string | null;
  /** Countdown target shown next to the title. */
  until?: number | null;
  /** Timestamp when an account flag/ban was detected. */
  detectedAt?: number | null;
  chips?: Array<{ label: string; tone: "ok" | "bad" | "neutral" }>;
  actions: AttentionAction[];
}

const SEVERITY_ORDER: Record<AttentionSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

/** Icon name for each severity. */
export const SEVERITY_ICON: Record<AttentionSeverity, "critical" | "warning" | "info"> = {
  critical: "critical",
  warning: "warning",
  info: "info",
};

export const SEVERITY_TONE: Record<AttentionSeverity, Tone> = {
  critical: "bad",
  warning: "warn",
  info: "info",
};

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isProviderTurnedOffGlobally(detail: string | null | undefined): boolean {
  return typeof detail === "string" && detail.endsWith(" is turned off on the Models page");
}

function isProviderTurnedOffForAccount(detail: string | null | undefined): boolean {
  return typeof detail === "string" && detail.endsWith(" is turned off for this account");
}

function isRetiredUnownedDetail(detail: string | null | undefined): boolean {
  return detail === "account does not own this provider model";
}

function isMissingProviderCredentialDetail(detail: string | null | undefined): boolean {
  return typeof detail === "string" && /^account has no .+ credential for this provider pool$/.test(detail);
}

/**
 * Suppress "No account can serve <model>" noise when a pool/model is unavailable
 * solely because the operator turned off its provider or no account owns a retired
 * provider model. Real operational failures (quota exhaustion, cooldowns, invalid
 * credentials, daily stops, etc.) continue to surface as critical alerts.
 */
function isNonActionableUnroutable(diag: DashboardRoutingDiagnostics): boolean {
  const entries = diag.accounts ?? [];
  if (entries.length === 0) return false;

  if (
    entries.some(
      (entry) =>
        entry.rejectedReason === "provider-ineligible" &&
        isProviderTurnedOffGlobally(entry.rejectedDetail),
    )
  ) {
    return true;
  }

  let sawIntentionalOrRetired = false;
  for (const entry of entries) {
    if (entry.rejectedReason === "disabled" || entry.rejectedReason === "flagged") {
      continue;
    }
    if (entry.rejectedReason !== "provider-ineligible") {
      return false;
    }
    if (
      isProviderTurnedOffForAccount(entry.rejectedDetail) ||
      isRetiredUnownedDetail(entry.rejectedDetail)
    ) {
      sawIntentionalOrRetired = true;
      continue;
    }
    if (isMissingProviderCredentialDetail(entry.rejectedDetail)) {
      continue;
    }
    return false;
  }
  return sawIntentionalOrRetired;
}

export function buildAttention(
  overview: DashboardOverview,
  now: number,
  name: (email: string) => string = (email) => email,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  const { accounts, routingDiagnostics, circuitBreakers } = overview;
  const paused = overview.protectivePause.until > now;

  if (paused) {
    items.push({
      id: "protective-pause",
      severity: "critical",
      title: "Routing is paused",
      detail:
        overview.protectivePause.reason ||
        "A serious provider signal triggered a protective pause. All traffic is held until it ends.",
      until: overview.protectivePause.until,
      actions: [],
    });
  }

  const { security } = overview;
  if (security.warning) {
    const adminExposed = !security.adminTokenConfigured;
    items.push({
      id: "security",
      // A container has to listen on 0.0.0.0 and cannot see where its port is
      // published, so there it is a note rather than a warning.
      severity: adminExposed || !security.inContainer ? "warning" : "info",
      title: adminExposed ? "Admin routes are exposed" : "Proxy listens on all interfaces",
      detail: security.warning,
      hint: security.inContainer ? null : "For local-only use, set bindHost to 127.0.0.1.",
      actions: [],
    });
  }

  const breakerModels = new Set<string>();
  for (const [model, until] of Object.entries(circuitBreakers.model)) {
    if (until <= now) continue;
    breakerModels.add(model);
    items.push({
      id: `breaker:${model}`,
      severity: "warning",
      title: `Circuit breaker open on ${model}`,
      detail:
        "Several accounts hit provider rate limits in a short window, so this model is paused. Resetting early can cause more rate limits.",
      until,
      actions: [{ kind: "reset-breaker", model }, { kind: "open-model", model }],
    });
  }
  const projectBreakers = Object.entries(circuitBreakers.project).filter(
    ([, until]) => until > now,
  );
  if (projectBreakers.length > 0) {
    items.push({
      id: "breaker:projects",
      severity: "warning",
      title: `${projectBreakers.length} project breaker${projectBreakers.length === 1 ? "" : "s"} open`,
      detail: "Individual Google Cloud projects are paused for specific models after repeated rate limits.",
      until: Math.max(...projectBreakers.map(([, until]) => until)),
      chips: projectBreakers.map(([key]) => ({ label: key, tone: "neutral" as const })),
      actions: [{ kind: "reset-breaker" }],
    });
  }

  // A pause already explains why nothing routes; per-model items would be noise.
  for (const [model, diag] of Object.entries(paused ? {} : routingDiagnostics)) {
    if (
      diag.selectedEmail ||
      breakerModels.has(model) ||
      model === "__default__" ||
      isNonActionableUnroutable(diag)
    ) {
      continue;
    }
    items.push({
      id: `unroutable:${model}`,
      severity: "critical",
      title: `No account can serve ${model}`,
      detail: diag.reason || "Every candidate was rejected by a routing check.",
      actions: [{ kind: "open-model", model }],
    });
  }

  for (const account of accounts) {
    const codexCredentialError = account.invalidProviders?.["openai-codex"];
    if (codexCredentialError) {
      items.push({
        id: `codex-credential:${account.email}`,
        severity: "warning",
        title: `Codex credential rejected for ${name(account.email)}`,
        detail: truncate(codexCredentialError, 220),
        hint: "Open this account to review the rejected Codex credential and re-authenticate it.",
        actions: [{ kind: "open-account", email: account.email }],
      });
    }

    const quarantinedProviders = Object.entries(account.quarantinedProviders ?? {});
    const hasProviderQuarantine = quarantinedProviders.length > 0 && account.status !== "flagged";
    if (hasProviderQuarantine) {
      const [firstProvider, firstQuarantine] = quarantinedProviders[0];
      items.push({
        id: `provider-quarantine:${account.email}`,
        severity: "critical",
        title: `${name(account.email)} quarantined on ${quarantinedProviders.map(([provider]) => providerLabel(provider)).join(", ")}`,
        ...(firstQuarantine.quarantinedAt ? { detectedAt: firstQuarantine.quarantinedAt } : {}),
        detail: truncate(firstQuarantine.reason || `Flagged by ${providerLabel(firstProvider)}.`, 220),
        hint: "Only the quarantined provider is out of rotation — sibling providers on this account keep serving. Restore lifts the quarantine once the provider has lifted its suspension.",
        actions: [
          { kind: "open-account", email: account.email },
          { kind: "restore", email: account.email },
        ],
      });
    }

    if (account.status === "flagged") {
      items.push({
        id: `flagged:${account.email}`,
        severity: "critical",
        title: `${name(account.email)} is quarantined`,
        ...(account.flaggedAt ? { detectedAt: account.flaggedAt } : {}),
        detail: truncate(
          account.lastError ||
            "Flagged after a provider enforcement signal. Keep it out of rotation until the provider restores access.",
          220,
        ),
        hint: errorHint(account.lastError),
        actions: [
          { kind: "open-account", email: account.email },
          { kind: "restore", email: account.email },
        ],
      });
    } else if (account.status === "error" && !hasProviderQuarantine) {
      items.push({
        id: `error:${account.email}`,
        severity: "warning",
        title: `${name(account.email)} is erroring`,
        detail: truncate(account.lastError || "Recent requests to this account failed.", 220),
        hint: errorHint(account.lastError),
        actions: [
          { kind: "open-account", email: account.email },
          { kind: "disable", email: account.email },
        ],
      });
    } else if (account.status === "disabled") {
      items.push({
        id: `disabled:${account.email}`,
        severity: "info",
        title: `${name(account.email)} is disabled`,
        detail: account.lastError
          ? truncate(account.lastError, 220)
          : "Taken out of service. Re-enable once the underlying problem is fixed.",
        hint: errorHint(account.lastError),
        actions: [
          { kind: "open-account", email: account.email },
          { kind: "enable", email: account.email },
        ],
      });
    }
  }

  const aicodeReauth = accounts.filter((a) => Boolean(a.authWarning));
  if (aicodeReauth.length > 0) {
    items.push({
      id: "aicode-reauth",
      severity: "warning",
      title:
        aicodeReauth.length === 1
          ? `${name(aicodeReauth[0].email)} needs re-authentication for AICode`
          : `${aicodeReauth.length} accounts need re-authentication for AICode`,
      detail: aicodeReauth[0].authWarning!.message,
      hint: "Google moved these personal accounts to AICode (enable-inference-traffic-migration); they need the aicode OAuth scope.",
      chips: aicodeReauth.map((a) => ({ label: name(a.email), tone: "neutral" as const })),
      actions:
        aicodeReauth.length === 1
          ? [{ kind: "open-account", email: aicodeReauth[0].email }]
          : [],
    });
  }

  const holding = accounts.filter(
    (a) => a.tokenBucket.enabled && a.tokenBucket.tokens < 1 && a.status !== "disabled" && a.status !== "flagged",
  );
  if (holding.length > 0) {
    const refills = holding
      .map((a) => a.tokenBucket.nextRefillAt)
      .filter((t): t is number => typeof t === "number" && t > now);
    items.push({
      id: "token-bucket",
      severity: "info",
      title: `Token bucket holding ${holding.length} account${holding.length === 1 ? "" : "s"}`,
      detail: "Hybrid routing pauses these accounts briefly so the provider is not hammered before the local refill.",
      until: refills.length > 0 ? Math.min(...refills) : null,
      chips: holding.map((a) => ({ label: name(a.email), tone: "neutral" as const })),
      actions: [],
    });
  }

  return items.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

/** Items that should raise the "needs you" count (info items do not). */
export function actionableCount(items: AttentionItem[]): number {
  return items.filter((item) => item.severity !== "info").length;
}
