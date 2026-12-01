import { DEFAULT_PROVIDER } from "../credential-helpers.js";

const TOS_SANCTION = /^this service has been disabled in this account for violation of (?:the )?terms of service\b/i;

export function isAntigravityAccountSanction(providerId: string, errorText: string): boolean {
  if (providerId !== DEFAULT_PROVIDER) return false;
  const text = errorText.trim();
  if (!text.startsWith("{") && !text.startsWith("[")) return TOS_SANCTION.test(text);
  try {
    const parsed: unknown = JSON.parse(text);
    return (Array.isArray(parsed) ? parsed : [parsed]).some((entry) => {
      if (!entry || typeof entry !== "object") return false;
      const error = ("error" in entry ? entry.error : entry) as { message?: unknown; status?: unknown } | null;
      return typeof error?.message === "string" &&
        (error.status === undefined || error.status === "PERMISSION_DENIED") &&
        TOS_SANCTION.test(error.message.trim());
    });
  } catch {
    return false;
  }
}

export const ANTIGRAVITY_QUARANTINE_PREFIX = "Quarantined after 403 (";

export function antigravityQuarantineReason(source: string, errorText: string): string {
  return `${ANTIGRAVITY_QUARANTINE_PREFIX}${source}): ${errorText.slice(0, 300)}`;
}
