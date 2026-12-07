import { createHash } from "node:crypto";
import { rotatorEnv } from "./env.js";

export const COMPACT_SESSION_REQUIRED = "compact_session_required";

/**
 * Bumped whenever a release changes what a persisted conversation link means.
 * Older links are discarded on load instead of blocking conversations that the
 * previous release pinned on every successful turn.
 */
export const CONVERSATION_LINK_STATE_VERSION = 2;

/**
 * `advisory` (default) keeps conversations on one account when routing already
 * does, but never fails a request: a normal rotation still serves the next
 * turn. `strict` restores the opt-in 409 `compact_session_required` contract
 * for clients that can compact. `off` disables link tracking entirely.
 *
 * Environment: `TUXEVIL_ROTATOR_CONVERSATION_GUARD=strict|off` (unset or any
 * other value = advisory).
 */
export type ConversationGuardMode = "off" | "advisory" | "strict";

export function conversationGuardMode(): ConversationGuardMode {
  const raw = (rotatorEnv("CONVERSATION_GUARD") ?? "").trim().toLowerCase();
  if (!raw) return "advisory";
  if (["strict", "on", "true", "1", "enforce"].includes(raw)) return "strict";
  if (["off", "0", "false", "no", "disabled"].includes(raw)) return "off";
  return "advisory";
}

/**
 * Fingerprint of one conversation: the model, the tool set, the first
 * user/assistant turns, and an optional explicit session identifier scoped to
 * the caller.
 *
 * Measured on production call logs: text alone merges unrelated sessions that
 * open with the same prompt; adding the tool hash and the model removes every
 * cross-tool and cross-model collision. Mixing in an explicit stable session
 * identifier (when the client sends one) also separates distinct sessions that
 * happen to share identical opening turns, while still allowing compaction to
 * produce a new fingerprint because the opening turns change. Caller identity
 * (`metadata.user_id`, `user`, or a virtual key) only scopes an explicit
 * session identifier; it never substitutes for one, because one caller may run
 * several concurrent conversations.
 *
 * Tradeoff: when a client sends no explicit stable session identifier, two
 * independent sessions with identical model, tool set, and first four turns
 * share the same content-based fingerprint, even if the caller differs. In
 * strict mode, once one session is linked to an account, the other may
 * receive `409 compact_session_required` until the link expires or the
 * session compacts; advisory mode (the default) never fails the request.
 */
export const CONVERSATION_FINGERPRINT_TURNS = 4;

const MAX_SESSION_ID_LENGTH = 512;

const SESSION_HEADER_NAMES = [
  "x-session-id",
  "x-session-affinity",
  "x-conversation-id",
  "session_id",
] as const;

const TURN_ROLES = new Set(["user", "human", "assistant", "model"]);

type LooseRecord = Record<string, unknown>;

function isRecord(value: unknown): value is LooseRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeIdentifier(value: unknown): string | null {
  const raw = Array.isArray(value)
    ? value.find((entry): entry is string => typeof entry === "string")
    : value;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SESSION_ID_LENGTH) return null;
  return trimmed;
}

function readSessionHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
): string | null {
  if (!headers) return null;
  const entries = Object.entries(headers);
  for (const name of SESSION_HEADER_NAMES) {
    const direct = normalizeIdentifier(headers[name]);
    if (direct) return direct;
    for (const [key, value] of entries) {
      if (key.toLowerCase() === name) {
        const matched = normalizeIdentifier(value);
        if (matched) return matched;
      }
    }
  }
  return null;
}

function readSessionFromBody(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const metadata = isRecord(body.metadata) ? body.metadata : null;
  const candidates = [
    metadata?.session_id,
    metadata?.conversation_id,
    body.prompt_cache_key,
    body.session_id,
    body.conversation_id,
  ];
  for (const candidate of candidates) {
    const cleaned = normalizeIdentifier(candidate);
    if (cleaned) return cleaned;
  }
  return null;
}

/**
 * Extracts an explicit stable session/conversation identifier from request
 * headers/body. Caller identity (body `metadata.user_id` or `user`) and the
 * optional virtual-key scope only namespace that explicit identifier; neither
 * one can distinguish sessions on its own. Per-request identifiers (e.g.
 * request IDs, idempotency keys, previous_response_id) are also deliberately
 * excluded so consecutive turns in one session keep the same ID.
 */
export function extractConversationSessionId(
  headers?: Record<string, string | string[] | undefined>,
  body?: unknown,
  clientScope?: string | null,
): string | null {
  const scope = normalizeIdentifier(clientScope);
  const explicit = readSessionHeader(headers) ?? readSessionFromBody(body);
  if (!explicit) return null;
  return scope ? JSON.stringify([scope, explicit]) : explicit;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function turnText(message: LooseRecord): string {
  const { content, parts } = message;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) ? String(part.text ?? part.input_text ?? part.output_text ?? "") : ""))
      .join("");
  }
  if (Array.isArray(parts)) {
    return parts.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("");
  }
  return JSON.stringify(content ?? parts ?? "");
}

/**
 * Returns the conversation key, or null when the request has too few turns
 * to identify a conversation (a single prompt is not a session).
 */
/** A conversation stays linked to the account that served it, until it is compacted or the link expires. */
export const CONVERSATION_LINK_TTL_MS = 24 * 60 * 60 * 1000;
export const CONVERSATION_LINK_LIMIT = 1000;

export type ConversationLink = { expiresAt: number; account: string };

/** Keeps live links only, and at most CONVERSATION_LINK_LIMIT of the newest ones. */
export function pruneConversationLinks(
  links: Record<string, ConversationLink>,
  now: number,
): Record<string, ConversationLink> {
  const live = Object.entries(links)
    .filter(([, link]) => link.expiresAt > now)
    .sort((a, b) => b[1].expiresAt - a[1].expiresAt)
    .slice(0, CONVERSATION_LINK_LIMIT);
  return Object.fromEntries(live);
}

export function conversationFingerprint(
  model: string,
  messages: unknown,
  tools: unknown,
  sessionId?: string | null,
): string | null {
  if (!Array.isArray(messages)) return null;
  const turns = messages
    .filter((message): message is LooseRecord => isRecord(message) && TURN_ROLES.has(String(message.role)))
    .slice(0, CONVERSATION_FINGERPRINT_TURNS);
  if (turns.length < CONVERSATION_FINGERPRINT_TURNS) return null;
  const turnPart = JSON.stringify(
    turns.map((turn) => [String(turn.role), turnText(turn).slice(0, 4000)]),
  );
  const cleanSessionId = normalizeIdentifier(sessionId);
  const parts = cleanSessionId
    ? [model, sha256(JSON.stringify(tools ?? [])), turnPart, cleanSessionId]
    : [model, sha256(JSON.stringify(tools ?? [])), turnPart];
  return sha256(JSON.stringify(parts));
}
