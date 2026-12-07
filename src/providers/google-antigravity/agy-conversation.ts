import { createHash, randomUUID } from "node:crypto";
import { computeAntigravitySessionId } from "./twin-payload.js";

const STATE_TTL_MS = 24 * 60 * 60 * 1000;
const STATE_LIMIT = 1000;

type State = {
  conversationId: string;
  trajectoryId: string;
  executionId: string;
  createdAtMs: number;
  step: number;
  expiresAt: number;
};

export type AgyConversationIds = {
  requestId: string;
  sessionId: string;
  conversationId: string;
  trajectoryId: string;
  executionId: string;
  createdAtMs: number;
  step: number;
  isNewTrajectory: boolean;
  labels: Record<string, string>;
};

const states = new Map<string, State>();
const aclsWrittenTrajectories = new Set<string>();

function stableUuid(value: string): string {
  const hex = createHash("sha256").update(value).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

function prune(now: number): void {
  for (const [key, state] of states) {
    if (state.expiresAt <= now) states.delete(key);
  }
  while (states.size > STATE_LIMIT) {
    const oldest = states.keys().next().value;
    if (oldest === undefined) break;
    states.delete(oldest);
  }
}

function isAnthropicModel(model: string): boolean {
  const name = model.toLowerCase().split("/").at(-1) ?? "";
  return name.includes("claude") || /^(opus|sonnet|haiku|fable)-/.test(name);
}

/** agy CLI identifiers for one conversation, isolated per account. */
export function nextAgyConversationIds(
  accountIdentity: string,
  conversationSeed: string,
  model: string,
  now = Date.now(),
): AgyConversationIds {
  prune(now);
  const key = createHash("sha256").update(`${accountIdentity}\n${conversationSeed}`).digest("hex");
  const previous = states.get(key);
  const isNewTrajectory = previous === undefined;
  const conversationId = previous?.conversationId ?? stableUuid(`agy-conversation\n${key}`);
  const state: State = {
    conversationId,
    trajectoryId: previous?.trajectoryId ?? randomUUID(),
    executionId: previous?.executionId ?? randomUUID().replace(/-/g, ""),
    createdAtMs: previous?.createdAtMs ?? now,
    step: (previous?.step ?? 0) + 1,
    expiresAt: now + STATE_TTL_MS,
  };
  states.delete(key);
  states.set(key, state);

  const usedClaude = isAnthropicModel(model);
  return {
    requestId: `agent/${state.conversationId}/${now}/${state.trajectoryId}/${state.step}`,
    sessionId: computeAntigravitySessionId(state.conversationId),
    conversationId: state.conversationId,
    trajectoryId: state.trajectoryId,
    executionId: state.executionId,
    createdAtMs: state.createdAtMs,
    step: state.step,
    isNewTrajectory,
    labels: {
      cascade_id: state.conversationId,
      last_step_index: String(state.step - 1),
      request_id: `${state.trajectoryId}-0`,
      root_cascade_id: state.conversationId,
      trajectory_id: state.trajectoryId,
      trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI",
      used_claude: String(usedClaude),
      used_claude_conservative: String(usedClaude),
      used_non_gemini_model: String(!model.toLowerCase().includes("gemini")),
    },
  };
}

export function hasAgyTrajectoryAclsWritten(trajectoryId: string): boolean {
  return aclsWrittenTrajectories.has(trajectoryId);
}

export function markAgyTrajectoryAclsWritten(trajectoryId: string): void {
  if (!trajectoryId) return;
  aclsWrittenTrajectories.delete(trajectoryId);
  aclsWrittenTrajectories.add(trajectoryId);
  while (aclsWrittenTrajectories.size > STATE_LIMIT) {
    const oldest = aclsWrittenTrajectories.values().next().value;
    if (oldest === undefined) break;
    aclsWrittenTrajectories.delete(oldest);
  }
}

export function resetAgyConversationStateForTest(): void {
  states.clear();
  aclsWrittenTrajectories.clear();
}
