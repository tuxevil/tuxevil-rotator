import { createHash } from "node:crypto";

export const COMPACT_SESSION_REQUIRED = "compact_session_required";

/**
 * Fingerprint of one conversation: the model, the tool set and the first
 * user/assistant turns. Measured on production call logs: text alone merges
 * unrelated sessions that open with the same prompt; adding the tool hash and
 * the model removes every cross-tool and cross-model collision, while keeping
 * the repeated conversations that matter.
 */
export const CONVERSATION_FINGERPRINT_TURNS = 4;

const TURN_ROLES = new Set(["user", "human", "assistant", "model"]);

type LooseRecord = Record<string, unknown>;

function isRecord(value: unknown): value is LooseRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
): string | null {
  if (!Array.isArray(messages)) return null;
  const turns = messages
    .filter((message): message is LooseRecord => isRecord(message) && TURN_ROLES.has(String(message.role)))
    .slice(0, CONVERSATION_FINGERPRINT_TURNS);
  if (turns.length < CONVERSATION_FINGERPRINT_TURNS) return null;
  const turnPart = JSON.stringify(
    turns.map((turn) => [String(turn.role), turnText(turn).slice(0, 4000)]),
  );
  return sha256(JSON.stringify([model, sha256(JSON.stringify(tools ?? [])), turnPart]));
}
