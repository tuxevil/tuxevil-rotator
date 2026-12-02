import type { AntigravitySanction } from "../../types.js";
import { DEFAULT_PROVIDER } from "../credential-helpers.js";

const TOS_SANCTION = /^this service has been disabled in this account for violation of (?:the )?terms of service\b/i;
const GOOGLE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAntigravityAccountSanction(
  providerId: string,
  operation: AntigravitySanction["operation"],
  httpStatus: number,
  errorText: string,
): AntigravitySanction | null {
  if (providerId !== DEFAULT_PROVIDER || httpStatus !== 403) return null;
  const text = errorText.trim();
  if (!text.startsWith("{") && !text.startsWith("[")) {
    return TOS_SANCTION.test(text) ? { operation, httpStatus } : null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isRecord(entry)) continue;
    const error = "error" in entry ? entry.error : entry;
    if (!isRecord(error) || typeof error.message !== "string" ||
        !TOS_SANCTION.test(error.message.trim()) ||
        (error.status !== undefined && error.status !== "PERMISSION_DENIED") ||
        (error.code !== undefined && error.code !== 403)) continue;
    const reason = Array.isArray(error.details)
      ? error.details.find((detail: unknown): detail is { reason: string } =>
          isRecord(detail) && detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
          typeof detail.reason === "string" && GOOGLE_CODE.test(detail.reason),
        )?.reason
      : undefined;
    return {
      operation,
      httpStatus,
      ...(error.status === "PERMISSION_DENIED" ? { googleStatus: error.status } : {}),
      ...(reason ? { googleReason: reason } : {}),
    };
  }
  return null;
}

export function isAntigravityAccountSanction(providerId: string, errorText: string): boolean {
  return parseAntigravityAccountSanction(providerId, "generation", 403, errorText) !== null;
}

export const ANTIGRAVITY_QUARANTINE_PREFIX = "Quarantined after 403 (";

export function antigravityQuarantineReason(operation: AntigravitySanction["operation"]): string {
  return `${ANTIGRAVITY_QUARANTINE_PREFIX}${operation}): This service has been disabled in this account for violation of Terms of Service.`;
}
