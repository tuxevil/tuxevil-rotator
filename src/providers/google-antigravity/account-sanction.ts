import type { AntigravitySanction } from "../../types.js";
import { ANTIGRAVITY_AGY_PROVIDER_ID } from "../antigravity-agy/identity.js";
import { DEFAULT_PROVIDER } from "../credential-helpers.js";

const ANTIGRAVITY_SANCTION_PROVIDERS = new Set([DEFAULT_PROVIDER, ANTIGRAVITY_AGY_PROVIDER_ID]);
const TOS_SANCTION = /\bthis service has been disabled in this account for violation of (?:the )?terms of service\b/i;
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
  if (!ANTIGRAVITY_SANCTION_PROVIDERS.has(providerId) || httpStatus !== 403) return null;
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
    if (!isRecord(error) ||
        (error.status !== undefined && error.status !== "PERMISSION_DENIED") ||
        (error.code !== undefined && error.code !== 403)) continue;
    const reasons = Array.isArray(error.details)
      ? error.details.filter((detail: unknown): detail is { reason: string } =>
          isRecord(detail) && detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
          typeof detail.reason === "string" && GOOGLE_CODE.test(detail.reason),
        ).map((detail) => detail.reason)
      : [];
    const explicitReason = reasons.find((reason) => reason === "TOS_VIOLATION");
    if (!explicitReason &&
        (typeof error.message !== "string" || !TOS_SANCTION.test(error.message.trim()))) continue;
    const reason = explicitReason ?? reasons[0];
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

const POLICY_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * codeassistclient.extractAIPolicyRequiredID: a 403 whose google.rpc.ErrorInfo
 * reason is AI_POLICY_REQUIRED asks the user to accept an AI policy
 * (`metadata.pa_id`). It is neither a ToS suspension nor a bad credential.
 * Returns the policy id ("" when Google omits it), or null otherwise.
 */
export function parseAntigravityAiPolicyRequired(
  providerId: string,
  httpStatus: number,
  errorText: string,
): string | null {
  if (!ANTIGRAVITY_SANCTION_PROVIDERS.has(providerId) || httpStatus !== 403) return null;
  const text = errorText.trim();
  if (!text.startsWith("{") && !text.startsWith("[")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isRecord(entry)) continue;
    const error = "error" in entry ? entry.error : entry;
    if (!isRecord(error) || !Array.isArray(error.details)) continue;
    for (const detail of error.details) {
      if (
        isRecord(detail) &&
        detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
        detail.reason === "AI_POLICY_REQUIRED"
      ) {
        const metadata = isRecord(detail.metadata) ? detail.metadata : {};
        const policyId = typeof metadata.pa_id === "string" ? metadata.pa_id.trim() : "";
        return POLICY_ID.test(policyId) ? policyId : "";
      }
    }
  }
  return null;
}

export function antigravityAiPolicyReason(policyId: string): string {
  return `AI policy acceptance required (403 AI_POLICY_REQUIRED${policyId ? `, policy ${policyId}` : ""}): open Antigravity with this account and accept the policy.`;
}

type ErrorInfoDetail = { reason: string; metadata: Record<string, unknown> };

function parseErrorInfoDetails(errorText: string): ErrorInfoDetail[] {
  // Callers may prefix the JSON body (e.g. "Forbidden (403): {...}").
  const text = errorText.trim();
  const start = text.search(/[{[]/);
  if (start === -1) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch {
    return [];
  }
  const out: ErrorInfoDetail[] = [];
  for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isRecord(entry)) continue;
    const error = "error" in entry ? entry.error : entry;
    if (!isRecord(error) || !Array.isArray(error.details)) continue;
    for (const detail of error.details) {
      if (
        isRecord(detail) &&
        detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
        typeof detail.reason === "string"
      ) {
        out.push({
          reason: detail.reason,
          metadata: isRecord(detail.metadata) ? detail.metadata : {},
        });
      }
    }
  }
  return out;
}

function safeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A 403 whose ErrorInfo reason is VALIDATION_REQUIRED (IneligibleTier reason
 * code in the 2.37.0 v1internal descriptor; metadata carries `validation_url`)
 * means the user must verify the account in a browser. The credential stays
 * valid, so it must not be treated as a ToS sanction. Returns the validation
 * URL ("" when absent), or null otherwise.
 */
export function parseAntigravityValidationRequired(
  providerId: string,
  httpStatus: number,
  errorText: string,
): string | null {
  if (!ANTIGRAVITY_SANCTION_PROVIDERS.has(providerId) || httpStatus !== 403) return null;
  const detail = parseErrorInfoDetails(errorText).find((d) => d.reason === "VALIDATION_REQUIRED");
  if (!detail) return null;
  return safeHttpsUrl(detail.metadata.validation_url) ?? "";
}

export function antigravityValidationRequiredReason(validationUrl: string): string {
  return `Account verification required (403 VALIDATION_REQUIRED): sign in to Antigravity with this account and complete verification${validationUrl ? ` at ${validationUrl}` : ""}.`;
}

const LOCATION_REASONS = new Set(["LOCATION_NOT_ELIGIBLE", "UNSUPPORTED_LOCATION"]);
const LOCATION_MESSAGE =
  /\b(?:user\s+)?location\s+(?:is\s+)?(?:not\s+supported|not\s+allowed|not\s+eligible)\b/i;

/**
 * A 403 caused by the egress IP's region (codeassistclient
 * observeAICodeHTTPRejection treats ErrorInfo reason LOCATION_NOT_ELIGIBLE as
 * a location block; UNSUPPORTED_LOCATION is the IneligibleTier equivalent).
 * It concerns the network path, not the account, so the credential must stay
 * valid. Returns the matched reason, or null otherwise.
 */
export function parseAntigravityLocationBlock(
  providerId: string,
  httpStatus: number,
  errorText: string,
): string | null {
  if (!ANTIGRAVITY_SANCTION_PROVIDERS.has(providerId) || httpStatus !== 403) return null;
  const detail = parseErrorInfoDetails(errorText).find((d) => LOCATION_REASONS.has(d.reason));
  if (detail) return detail.reason;
  return LOCATION_MESSAGE.test(errorText) ? "LOCATION_NOT_SUPPORTED" : null;
}

export const ANTIGRAVITY_LOCATION_BLOCK_COOLDOWN_MS = 30 * 60 * 1000;

export const ANTIGRAVITY_QUARANTINE_PREFIX = "Quarantined after 403 (";

export function antigravityQuarantineReason(operation: AntigravitySanction["operation"]): string {
  return `${ANTIGRAVITY_QUARANTINE_PREFIX}${operation}): This service has been disabled in this account for violation of Terms of Service.`;
}
