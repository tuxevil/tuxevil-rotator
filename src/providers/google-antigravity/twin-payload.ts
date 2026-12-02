import { randomUUID } from "node:crypto";
import { rotatorEnv } from "../../env.js";
import {
  ANTIGRAVITY_IDENTITY_PROMPT,
  ANTIGRAVITY_IDENTITY_PROMPT_GENERIC,
  ANTIGRAVITY_IDENTITY_PROMPT_LEGACY,
  type AccountRuntime,
} from "../../types.js";
import {
  SIDELOAD_OPEN_TAG,
  isPromptSanitizerEnabled,
  sanitizeContentsArray,
  sanitizeSystemInstructionParts,
  sideloadSystemInstructionIfNeeded,
} from "./prompt-sanitizer.js";

const KNOWN_IDENTITY_PROMPTS = [
  ANTIGRAVITY_IDENTITY_PROMPT_GENERIC,
  ANTIGRAVITY_IDENTITY_PROMPT_LEGACY,
];

export type AntigravitySystemPromptMode =
  | "default-identity"
  | "prepend"
  | "twin"
  | "passthrough";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getAntigravitySystemPromptMode(): AntigravitySystemPromptMode {
  const raw = (rotatorEnv("ANTIGRAVITY_SYSTEM_PROMPT_MODE") || "")
    .trim()
    .toLowerCase();
  if (
    raw === "default-identity" ||
    raw === "prepend" ||
    raw === "passthrough" ||
    raw === "twin"
  ) {
    return raw;
  }
  return "twin";
}

/**
 * Matches Antigravity ccpa.HashSessionID (64-bit FNV-1a signed decimal string).
 */
export function computeAntigravitySessionId(seed: string): string {
  const FNV_OFFSET = 0xcbf29ce484222325n;
  const FNV_PRIME = 0x100000001b3n;
  const MASK_64 = 0xffffffffffffffffn;
  let hash = FNV_OFFSET;
  const bytes = Buffer.from(seed, "utf8");
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return BigInt.asIntN(64, hash).toString(10);
}

/**
 * Matches Antigravity ccpa.ComputeRequestID (`prefix/uuid`).
 */
export function computeAntigravityRequestId(prefix = "agent"): string {
  const cleanPrefix = prefix.trim() || "unknown";
  return `${cleanPrefix}/${randomUUID()}`;
}

// modelapiccpa.buildGenerateStreamRequest rejects any other requestType.
export const ANTIGRAVITY_REQUEST_TYPES: ReadonlySet<string> = new Set([
  "agent",
  "custom_agent",
  "chat",
  "eval",
  "plan",
  "mquery",
  "command",
  "fastapply",
  "checkpoint",
  "context_check",
  "agent_monitoring",
  "antigravity_review",
  "generate_commit_message",
]);

export function normalizeAntigravityRequestType(value: unknown): string {
  return typeof value === "string" && ANTIGRAVITY_REQUEST_TYPES.has(value)
    ? value
    : "agent";
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** True when `value` is already a ccpa.HashSessionID output (signed int64). */
export function isAntigravitySessionHash(value: string): boolean {
  if (!/^-?(?:0|[1-9]\d{0,19})$/.test(value)) return false;
  const n = BigInt(value);
  return n >= INT64_MIN && n <= INT64_MAX;
}

// aiplatform.master enum numbers. ccpahttp.MarshalRequest switches protojson
// to UseEnumNumbers once thinkingLevel is EXTRA_HIGH (5) or above.
const THINKING_LEVEL_NUMBERS: Record<string, number> = {
  THINKING_LEVEL_UNSPECIFIED: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  MINIMAL: 4,
  EXTRA_HIGH: 5,
  MAX: 6,
  XHIGH: 7,
};
const FUNCTION_CALLING_MODE_NUMBERS: Record<string, number> = {
  MODE_UNSPECIFIED: 0,
  AUTO: 1,
  ANY: 2,
  NONE: 3,
  VALIDATED: 5,
};

function thinkingLevelNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string") return THINKING_LEVEL_NUMBERS[value.toUpperCase()];
  return undefined;
}

/**
 * Applies ccpahttp.MarshalRequest's enum encoding: with thinkingLevel >= 5 the
 * app serializes every enum as its number, so the enums the rotator emits
 * (thinkingLevel and functionCallingConfig.mode) follow suit.
 */
function applyEnumNumberEncoding(request: Record<string, unknown>): void {
  const generationConfig = isRecord(request.generationConfig) ? request.generationConfig : null;
  const thinkingConfig = generationConfig && isRecord(generationConfig.thinkingConfig)
    ? generationConfig.thinkingConfig
    : null;
  const level = thinkingLevelNumber(thinkingConfig?.thinkingLevel);
  if (!generationConfig || !thinkingConfig || level === undefined || level < 5) return;
  request.generationConfig = {
    ...generationConfig,
    thinkingConfig: { ...thinkingConfig, thinkingLevel: level },
  };
  const toolConfig = isRecord(request.toolConfig) ? request.toolConfig : null;
  const calling = toolConfig && isRecord(toolConfig.functionCallingConfig)
    ? toolConfig.functionCallingConfig
    : null;
  if (toolConfig && calling && typeof calling.mode === "string") {
    const mode = FUNCTION_CALLING_MODE_NUMBERS[calling.mode.toUpperCase()];
    if (mode !== undefined) {
      request.toolConfig = { ...toolConfig, functionCallingConfig: { ...calling, mode } };
    }
  }
}

// v1internal.GenerateContentRequest carries exactly these fields.
const V1INTERNAL_ENVELOPE_FIELDS = new Set([
  "project",
  "requestId",
  "request",
  "model",
  "userPromptId",
  "userAgent",
  "requestType",
  "enabledCreditTypes",
]);

/**
 * Final wire envelope: drops fields v1internal.GenerateContentRequest does not
 * define, and only sends GOOGLE_ONE_AI credits when the operator opts in (the
 * app sends them only after the user enables AI credits).
 */
export function toAntigravityWireEnvelope(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (V1INTERNAL_ENVELOPE_FIELDS.has(key) && key !== "enabledCreditTypes") {
      out[key] = value;
    }
  }
  if (rotatorEnv("ANTIGRAVITY_USE_AI_CREDITS")?.trim().toLowerCase() === "true") {
    out.enabledCreditTypes = ["GOOGLE_ONE_AI"];
  }
  return out;
}

/**
 * Wraps a user prompt with Antigravity's <USER_REQUEST> tag convention.
 */
export function wrapAntigravityUserRequest(text: string): string {
  if (!text || text.includes("<USER_REQUEST>")) return text;
  return `<USER_REQUEST>\n${text}\n</USER_REQUEST>`;
}

/**
 * Identity prompt Antigravity.app would send for this account: the generic
 * variant unless Google explicitly turned `generic-system-prompt` off for it.
 */
export function resolveAntigravityIdentityPrompt(
  account: Pick<AccountRuntime, "aicodeEligibility">,
): string {
  return account.aicodeEligibility?.genericSystemPrompt === false
    ? ANTIGRAVITY_IDENTITY_PROMPT_LEGACY
    : ANTIGRAVITY_IDENTITY_PROMPT_GENERIC;
}

export function composeAntigravitySystemInstruction(
  callerSystemText: string,
  mode: AntigravitySystemPromptMode = getAntigravitySystemPromptMode(),
  identity: string = ANTIGRAVITY_IDENTITY_PROMPT,
): string | null {
  const trimmed = callerSystemText.trim();
  if (mode === "passthrough") {
    return trimmed || null;
  }
  if (!trimmed) {
    return identity;
  }
  if (mode === "prepend" || mode === "twin") {
    if (trimmed.includes(identity)) return trimmed;
    // A payload composed before the account was known may carry the other
    // variant; swap it so exactly one identity matching the account remains.
    for (const known of KNOWN_IDENTITY_PROMPTS) {
      if (known !== identity && trimmed.includes(known)) {
        return trimmed.replace(known, identity);
      }
    }
    return `${identity}\n\n${trimmed}`;
  }
  return trimmed;
}

function extractSystemInstructionText(systemInstruction: unknown): string {
  if (typeof systemInstruction === "string") return systemInstruction;
  if (!isRecord(systemInstruction) || !Array.isArray(systemInstruction.parts)) {
    return "";
  }
  return systemInstruction.parts
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

function buildTwinSystemInstruction(
  composedText: string,
  original: unknown,
): Record<string, unknown> {
  const extraParts =
    isRecord(original) && Array.isArray(original.parts)
      ? original.parts.filter(
          (part) => !isRecord(part) || typeof part.text !== "string",
        )
      : [];
  // Antigravity's Go codeassistclient builds SystemInstruction as Content{Parts}
  // with empty Role (omitted by protojson in proto3).
  return {
    parts: [{ text: composedText }, ...extraParts],
  };
}

const trailingContinueSkipped = new WeakSet<object>();

/**
 * Ensures an Antigravity `v1internal` payload carries IDE/CLI twin envelope
 * fields (`requestId`, `userPromptId`, `userAgent`, an allowlisted
 * `requestType`), signed FNV-1a `request.sessionId`, `request.systemInstruction`,
 * and `<USER_REQUEST>` wrapping without mutating caller-owned nested request
 * objects.
 */
export function applyAntigravityTwinPayload<T extends Record<string, unknown>>(
  payload: T,
  options?: {
    skipTrailingContinueWrap?: boolean;
    skipPromptInjection?: boolean;
    /** Identity variant for the target account (`generic-system-prompt`). */
    identityPrompt?: string;
  },
): T {
  const out: Record<string, unknown> = { ...payload };
  if (typeof out.requestId !== "string" || !out.requestId) {
    out.requestId = computeAntigravityRequestId("agent");
  }
  if (typeof out.userPromptId !== "string" || !out.userPromptId) {
    out.userPromptId = randomUUID();
  }
  if (typeof out.userAgent !== "string" || !out.userAgent) {
    out.userAgent = "antigravity";
  }
  out.requestType = normalizeAntigravityRequestType(out.requestType);

  if (!isRecord(out.request)) return out as T;

  const reqClone: Record<string, unknown> = { ...out.request };
  const promptMode = getAntigravitySystemPromptMode();
  const sanitizerEnabled =
    !options?.skipPromptInjection && isPromptSanitizerEnabled();
  const targetIdentity = options?.identityPrompt ?? ANTIGRAVITY_IDENTITY_PROMPT;
  const codemodeState = { remainingChars: 20_000 };

  if (sanitizerEnabled && reqClone.systemInstruction !== undefined) {
    const rawSi = reqClone.systemInstruction;
    if (typeof rawSi === "string") {
      const sanitizedParts = sanitizeSystemInstructionParts(
        [{ text: rawSi }],
        targetIdentity,
        { codemodeState },
      );
      const mergedText = sanitizedParts
        .map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : ""))
        .filter(Boolean)
        .join("\n\n");
      reqClone.systemInstruction = mergedText
        ? { parts: [{ text: mergedText }] }
        : undefined;
    } else if (isRecord(rawSi) && Array.isArray(rawSi.parts)) {
      const sanitizedParts = sanitizeSystemInstructionParts(
        rawSi.parts,
        targetIdentity,
        { codemodeState },
      );
      if (sanitizedParts.length > 0) {
        reqClone.systemInstruction = { ...rawSi, parts: sanitizedParts };
      } else {
        delete reqClone.systemInstruction;
      }
    }
  }

  const rawContents = Array.isArray(reqClone.contents) ? reqClone.contents : null;

  if (rawContents) {
    let clonedContents: unknown[] = rawContents.map((turn) =>
      isRecord(turn)
        ? {
            ...turn,
            ...(Array.isArray(turn.parts)
              ? {
                  parts: turn.parts.map((part) =>
                    isRecord(part) ? { ...part } : part,
                  ),
                }
              : {}),
          }
        : turn,
    );

    if (sanitizerEnabled) {
      clonedContents = sanitizeContentsArray(clonedContents, targetIdentity, {
        codemodeState,
      });
    }

    const shouldSkipTrailingContinueWrap = Boolean(
      options?.skipTrailingContinueWrap ||
        trailingContinueSkipped.has(out.request) ||
        trailingContinueSkipped.has(rawContents),
    );
    const lastTurn = clonedContents[clonedContents.length - 1];
    const endsWithSyntheticContinue =
      shouldSkipTrailingContinueWrap &&
      clonedContents.length > 1 &&
      isRecord(lastTurn) &&
      lastTurn.role === "user";

    if (promptMode === "twin" && !options?.skipPromptInjection) {
      const searchEnd = endsWithSyntheticContinue
        ? clonedContents.length - 2
        : clonedContents.length - 1;
      for (let idx = searchEnd; idx >= 0; idx--) {
        const turn = clonedContents[idx];
        if (isRecord(turn) && turn.role === "user" && Array.isArray(turn.parts)) {
          for (const part of turn.parts) {
            if (
              isRecord(part) &&
              typeof part.text === "string" &&
              part.text.trim() &&
              !part.text.startsWith(SIDELOAD_OPEN_TAG)
            ) {
              part.text = wrapAntigravityUserRequest(part.text);
              idx = -1;
              break;
            }
          }
        }
      }
    }

    if (endsWithSyntheticContinue) {
      trailingContinueSkipped.add(reqClone);
      trailingContinueSkipped.add(clonedContents);
    }

    reqClone.contents = clonedContents;
  }

  // ccpahttp.shallowCloneAndStamp never copies service_account to the wire.
  delete reqClone.serviceAccount;
  applyEnumNumberEncoding(reqClone);

  if (!options?.skipPromptInjection) {
    const existingSystemText = extractSystemInstructionText(reqClone.systemInstruction);
    let systemText = composeAntigravitySystemInstruction(
      existingSystemText,
      promptMode,
      options?.identityPrompt,
    );
    if (
      sanitizerEnabled &&
      systemText &&
      promptMode !== "passthrough" &&
      Array.isArray(reqClone.contents)
    ) {
      const sideloadResult = sideloadSystemInstructionIfNeeded(
        systemText,
        reqClone.contents,
        targetIdentity,
      );
      if (sideloadResult.sideloaded) {
        systemText = sideloadResult.systemText;
        reqClone.contents = sideloadResult.contents;
      }
    }
    if (systemText) {
      reqClone.systemInstruction = buildTwinSystemInstruction(
        systemText,
        reqClone.systemInstruction,
      );
    } else if (
      promptMode === "passthrough" &&
      isRecord(reqClone.systemInstruction) &&
      "role" in reqClone.systemInstruction
    ) {
      const { role: _role, ...rest } = reqClone.systemInstruction;
      reqClone.systemInstruction = rest;
    }
  }

  if (Array.isArray(reqClone.contents)) {
    if (typeof reqClone.sessionId !== "string" || !reqClone.sessionId.trim()) {
      const firstTurn = reqClone.contents[0];
      const seed =
        isRecord(firstTurn) && "parts" in firstTurn
          ? JSON.stringify(firstTurn.parts ?? "antigravity")
          : JSON.stringify("antigravity");
      reqClone.sessionId = computeAntigravitySessionId(seed);
    }
  } else if (typeof reqClone.sessionId !== "string" || !reqClone.sessionId.trim()) {
    reqClone.sessionId = computeAntigravitySessionId("antigravity");
  }
  // ccpa.BuildRequest always sends HashSessionID(conversation id); hash a raw
  // caller session id (e.g. a UUID) the same way.
  if (typeof reqClone.sessionId === "string" && !isAntigravitySessionHash(reqClone.sessionId)) {
    reqClone.sessionId = computeAntigravitySessionId(reqClone.sessionId);
  }

  out.request = reqClone;
  return out as T;
}
