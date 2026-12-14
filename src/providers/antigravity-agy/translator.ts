// Request/response translator between pi-antigravity-rotator's Gemini-native
// envelope (`RequestBody` -> Gemini SSE) and Antigravity `language_server`'s
// `GetModelResponse` / `StreamModelResponse` Connect-RPC payloads.

import { logger } from "../../logger.js";
import type { RequestBody } from "../../proxy.js";
import { toWellFormedString } from "./ls-client.js";
import type {
  LsGetModelResponseMedia,
  LsGetModelResponseMessage,
  LsGetModelResponseRequest,
  LsGetModelResponseResponse,
  LsGetModelResponseTool,
  LsGetModelResponseToolCall,
  LsGetModelResponseToolChoice,
  LsModelUsageStats,
  LsStreamModelResponseFrame,
  LsThinkingLevel,
} from "./ls-client.js";

export const AGY_MAX_MESSAGES = 256;
export const AGY_MAX_THINKING_SIGNATURE_BYTES = 65_536;
const AGY_FOLDED_SUMMARY_MAX_CHARS = 24_000;
const translatorLogger = logger.child("provider/antigravity-agy/translator");

function sanitizeThinkingSignature(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > AGY_MAX_THINKING_SIGNATURE_BYTES) {
    translatorLogger.warn(
      `Stripped oversized thinking_signature (${bytes} bytes > ${AGY_MAX_THINKING_SIGNATURE_BYTES}) to avoid language_server INVALID_ARGUMENT`,
    );
    return undefined;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractTextParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const texts: string[] = [];
  for (const part of parts) {
    if (isRecord(part) && typeof part.text === "string" && part.thought !== true) {
      texts.push(part.text);
    }
  }
  return texts.join("");
}

function resolveThinkingLevel(
  request: Record<string, unknown>,
  modelName: string,
): LsThinkingLevel | undefined {
  const genConfig = isRecord(request.generationConfig) ? request.generationConfig : null;
  const thinkingConfig =
    genConfig && isRecord(genConfig.thinkingConfig) ? genConfig.thinkingConfig : null;
  const explicit =
    thinkingConfig && typeof thinkingConfig.thinkingLevel === "string"
      ? thinkingConfig.thinkingLevel.trim().toUpperCase()
      : "";
  const suffix = modelName.toLowerCase();

  const level =
    explicit ||
    (suffix.endsWith("-xhigh") || suffix.endsWith("@xhigh")
      ? "XHIGH"
      : suffix.endsWith("-high") || suffix.endsWith("@high")
        ? "HIGH"
        : suffix.endsWith("-medium") || suffix.endsWith("@medium")
          ? "MEDIUM"
          : suffix.endsWith("-low") || suffix.endsWith("@low")
            ? "LOW"
            : suffix.endsWith("-minimal") || suffix.endsWith("@minimal")
              ? "MINIMAL"
              : "");

  switch (level) {
    case "LOW":
      return "GET_MODEL_RESPONSE_THINKING_LEVEL_LOW";
    case "MEDIUM":
      return "GET_MODEL_RESPONSE_THINKING_LEVEL_MEDIUM";
    case "HIGH":
      return "GET_MODEL_RESPONSE_THINKING_LEVEL_HIGH";
    case "MINIMAL":
      return "GET_MODEL_RESPONSE_THINKING_LEVEL_MINIMAL";
    case "XHIGH":
      return "GET_MODEL_RESPONSE_THINKING_LEVEL_XHIGH";
    default:
      return undefined;
  }
}

function translateTools(rawTools: unknown): LsGetModelResponseTool[] {
  if (!Array.isArray(rawTools)) return [];
  const tools: LsGetModelResponseTool[] = [];
  for (const entry of rawTools) {
    if (!isRecord(entry)) continue;
    const decls = Array.isArray(entry.functionDeclarations)
      ? entry.functionDeclarations
      : [];
    for (const decl of decls) {
      if (!isRecord(decl) || typeof decl.name !== "string" || !decl.name) continue;
      const schema = decl.parameters ?? decl.parametersJsonSchema ?? {
        type: "object",
        properties: {},
      };
      tools.push({
        name: decl.name,
        ...(typeof decl.description === "string" && decl.description
          ? { description: decl.description }
          : {}),
        jsonSchemaString:
          typeof schema === "string" ? schema : JSON.stringify(schema),
      });
    }
  }
  return tools;
}

function translateToolChoice(rawToolConfig: unknown): LsGetModelResponseToolChoice | undefined {
  if (!isRecord(rawToolConfig)) return undefined;
  const fcc = isRecord(rawToolConfig.functionCallingConfig)
    ? rawToolConfig.functionCallingConfig
    : null;
  if (!fcc) return undefined;
  const allowed = Array.isArray(fcc.allowedFunctionNames)
    ? fcc.allowedFunctionNames.filter((n): n is string => typeof n === "string" && n.length > 0)
    : [];
  const mode = typeof fcc.mode === "string" ? fcc.mode.toUpperCase() : "";
  if (mode === "NONE") {
    return { mode: "GET_MODEL_RESPONSE_TOOL_CHOICE_MODE_NONE" };
  }
  if (mode === "ANY") {
    if (allowed.length === 1) {
      return { toolName: allowed[0] };
    }
    return { mode: "GET_MODEL_RESPONSE_TOOL_CHOICE_MODE_REQUIRED" };
  }
  if (mode === "AUTO") {
    return { mode: "GET_MODEL_RESPONSE_TOOL_CHOICE_MODE_AUTO" };
  }
  return undefined;
}

function extractFunctionResponseMessage(
  part: Record<string, unknown>,
  nextSyntheticId: () => number,
): LsGetModelResponseMessage | null {
  const fr = isRecord(part.functionResponse)
    ? part.functionResponse
    : isRecord(part.function_response)
      ? part.function_response
      : null;
  if (!fr) return null;
  const callId =
    typeof fr.id === "string" && fr.id
      ? fr.id
      : typeof fr.name === "string" && fr.name
        ? fr.name
        : `call_${nextSyntheticId()}`;
  const responseVal = fr.response;
  const responseText =
    typeof responseVal === "string"
      ? responseVal
      : isRecord(responseVal) &&
          typeof responseVal.output === "string" &&
          Object.keys(responseVal).length === 1
        ? responseVal.output
        : JSON.stringify(responseVal ?? {});
  const isError =
    isRecord(responseVal) &&
    (responseVal.isError === true || typeof responseVal.error === "string");
  return {
    role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL",
    toolCallId: callId,
    text: responseText,
    ...(isError ? { toolResultIsError: true } : {}),
  };
}

function extractInlineMedia(part: Record<string, unknown>): LsGetModelResponseMedia | null {
  const inline = isRecord(part.inlineData)
    ? part.inlineData
    : isRecord(part.inline_data)
      ? part.inline_data
      : null;
  if (!inline || typeof inline.data !== "string") return null;
  return {
    mimeType:
      typeof inline.mimeType === "string"
        ? inline.mimeType
        : typeof inline.mime_type === "string"
          ? inline.mime_type
          : "application/octet-stream",
    inlineData: inline.data,
  };
}

function translateContents(rawContents: unknown): LsGetModelResponseMessage[] {
  if (!Array.isArray(rawContents)) return [];
  const messages: LsGetModelResponseMessage[] = [];
  let syntheticCallCounter = 0;
  const nextSyntheticId = () => ++syntheticCallCounter;

  for (const turn of rawContents) {
    if (!isRecord(turn)) continue;
    const roleRaw = typeof turn.role === "string" ? turn.role.toLowerCase() : "user";
    const parts = Array.isArray(turn.parts) ? turn.parts : [];

    if (roleRaw === "model" || roleRaw === "assistant") {
      const textChunks: string[] = [];
      const thinkingChunks: string[] = [];
      let thinkingSignature: string | undefined;
      const toolCalls: LsGetModelResponseToolCall[] = [];
      const media: LsGetModelResponseMedia[] = [];
      const toolMessages: LsGetModelResponseMessage[] = [];

      for (const part of parts) {
        if (!isRecord(part)) continue;
        // applyAntigravityTwinPayload rewrites Gemini functionResponse turns to role="model"
        // for v1internal parity; language_server still expects ROLE_TOOL messages for results.
        const toolMsg = extractFunctionResponseMessage(part, nextSyntheticId);
        if (toolMsg) {
          toolMessages.push(toolMsg);
          continue;
        }
        const partSig = sanitizeThinkingSignature(part.thoughtSignature);
        if (partSig) {
          thinkingSignature = partSig;
        }
        if (part.thought === true && typeof part.text === "string") {
          thinkingChunks.push(part.text);
          continue;
        }
        if (typeof part.text === "string") {
          textChunks.push(part.text);
          continue;
        }
        const fc = isRecord(part.functionCall)
          ? part.functionCall
          : isRecord(part.function_call)
            ? part.function_call
            : null;
        if (fc && typeof fc.name === "string") {
          const callId =
            typeof fc.id === "string" && fc.id
              ? fc.id
              : `call_${nextSyntheticId()}`;
          toolCalls.push({
            id: callId,
            name: fc.name,
            argumentsJson: JSON.stringify(isRecord(fc.args) ? fc.args : {}),
            ...(partSig ? { thinkingSignature: partSig } : {}),
          });
          continue;
        }
        const mediaItem = extractInlineMedia(part);
        if (mediaItem) {
          media.push(mediaItem);
        }
      }

      if (
        textChunks.length > 0 ||
        thinkingChunks.length > 0 ||
        toolCalls.length > 0 ||
        media.length > 0
      ) {
        messages.push({
          role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL",
          ...(textChunks.length > 0 ? { text: textChunks.join("") } : {}),
          ...(thinkingChunks.length > 0 ? { thinking: thinkingChunks.join("") } : {}),
          ...(thinkingSignature ? { thinkingSignature } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          ...(media.length > 0 ? { media } : {}),
        });
      }
      for (const tm of toolMessages) {
        messages.push(tm);
      }
      continue;
    }

    // User / function turns: split functionResponse parts into TOOL messages and
    // regular text/media parts into USER messages.
    const textChunks: string[] = [];
    const media: LsGetModelResponseMedia[] = [];
    const toolMessages: LsGetModelResponseMessage[] = [];

    for (const part of parts) {
      if (!isRecord(part)) continue;
      const toolMsg = extractFunctionResponseMessage(part, nextSyntheticId);
      if (toolMsg) {
        toolMessages.push(toolMsg);
        continue;
      }
      if (typeof part.text === "string") {
        textChunks.push(part.text);
        continue;
      }
      const mediaItem = extractInlineMedia(part);
      if (mediaItem) {
        media.push(mediaItem);
      }
    }

    for (const tm of toolMessages) {
      messages.push(tm);
    }
    if (textChunks.length > 0 || media.length > 0 || toolMessages.length === 0) {
      messages.push({
        role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER",
        ...(textChunks.length > 0 ? { text: textChunks.join("") } : {}),
        ...(media.length > 0 ? { media } : {}),
      });
    }
  }

  if (messages.at(-1)?.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL") {
    messages.push({
      role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER",
      text: "Continue",
    });
  }

  const coalesced = coalesceAdjacentMessages(messages);
  if (coalesced.at(-1)?.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL") {
    coalesced.push({
      role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER",
      text: "Continue",
    });
  }
  const { messages: fitted, foldedCount } = fitMessagesToLimit(
    coalesced,
    AGY_MAX_MESSAGES,
  );
  if (foldedCount > 0) {
    translatorLogger.warn(
      `Folded ${coalesced.length} -> ${fitted.length} messages (${foldedCount} older messages summarized) to fit ${AGY_MAX_MESSAGES}-item limit`,
    );
  }
  const { messages: sanitized, downgradedCount } = sanitizeOrphanedToolMessages(fitted);
  if (downgradedCount > 0) {
    translatorLogger.warn(
      `Downgraded ${downgradedCount} orphaned tool result message(s) without a matching earlier tool call`,
    );
  }
  return sanitized;
}

function joinOptionalText(a?: string, b?: string): string | undefined {
  if (a && b) return `${a}\n\n${b}`;
  return a ?? b;
}

function coalesceAdjacentMessages(
  messages: LsGetModelResponseMessage[],
): LsGetModelResponseMessage[] {
  const out: LsGetModelResponseMessage[] = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER" &&
      msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER"
    ) {
      const text = joinOptionalText(prev.text, msg.text);
      const media = [...(prev.media ?? []), ...(msg.media ?? [])];
      out[out.length - 1] = {
        role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER",
        ...(text !== undefined ? { text } : {}),
        ...(media.length > 0 ? { media } : {}),
      };
      continue;
    }
    if (
      prev &&
      prev.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL" &&
      msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL" &&
      !prev.toolCalls?.length &&
      !msg.toolCalls?.length &&
      !prev.thinkingSignature &&
      !msg.thinkingSignature
    ) {
      const text = joinOptionalText(prev.text, msg.text);
      const thinking = joinOptionalText(prev.thinking, msg.thinking);
      const media = [...(prev.media ?? []), ...(msg.media ?? [])];
      out[out.length - 1] = {
        role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL",
        ...(text !== undefined ? { text } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(media.length > 0 ? { media } : {}),
      };
      continue;
    }
    out.push({ ...msg });
  }
  return out;
}

function truncateSummaryText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  // Avoid splitting a surrogate pair: a lone surrogate serializes as \udXXX and
  // the language_server proto JSON parser rejects it with HTTP 400.
  return `${toWellFormedString(trimmed.slice(0, maxChars))}...`;
}

function formatFoldedMessage(msg: LsGetModelResponseMessage): string {
  if (msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL") {
    const label = msg.toolCallId ? `Tool(${msg.toolCallId})` : "Tool";
    const body = msg.text ? truncateSummaryText(msg.text, 200) : "";
    return body ? `${label}: ${body}` : label;
  }
  if (msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL") {
    const parts: string[] = [];
    if (msg.text) parts.push(`Assistant: ${truncateSummaryText(msg.text, 400)}`);
    if (msg.toolCalls?.length) {
      parts.push(`Assistant tools: ${msg.toolCalls.map((t) => t.name).join(", ")}`);
    }
    return parts.join("\n") || "Assistant: ...";
  }
  return msg.text ? `User: ${truncateSummaryText(msg.text, 400)}` : "User: [media]";
}

function groupTurnUnits(
  messages: LsGetModelResponseMessage[],
): LsGetModelResponseMessage[][] {
  // Map each MODEL turn with toolCalls to the farthest ROLE_TOOL result whose
  // nearest preceding declaration of that toolCallId is that MODEL turn.
  // This keeps tool calls and their results atomic even when USER media/text
  // messages or other turns appear between parallel tool results.
  const latestDeclByCallId = new Map<string, number>();
  const ownerEnd = new Map<number, number>();
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (
      msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL" &&
      msg.toolCalls &&
      msg.toolCalls.length > 0
    ) {
      for (const tc of msg.toolCalls) {
        if (tc.id) latestDeclByCallId.set(tc.id, idx);
      }
    } else if (
      msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL" &&
      msg.toolCallId
    ) {
      const ownerIdx = latestDeclByCallId.get(msg.toolCallId);
      if (ownerIdx !== undefined) {
        const prevEnd = ownerEnd.get(ownerIdx) ?? ownerIdx;
        if (idx > prevEnd) ownerEnd.set(ownerIdx, idx);
      }
    }
  }

  const units: LsGetModelResponseMessage[][] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (
      msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL" &&
      msg.toolCalls &&
      msg.toolCalls.length > 0
    ) {
      let unitEnd = ownerEnd.get(i) ?? i;
      for (let j = i + 1; j <= unitEnd; j++) {
        const nestedEnd = ownerEnd.get(j);
        if (nestedEnd !== undefined && nestedEnd > unitEnd) {
          unitEnd = nestedEnd;
        }
      }
      while (
        unitEnd + 1 < messages.length &&
        messages[unitEnd + 1].role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL"
      ) {
        unitEnd++;
      }
      units.push(messages.slice(i, unitEnd + 1));
      i = unitEnd + 1;
      continue;
    }
    units.push([msg]);
    i++;
  }
  return units;
}

/**
 * Ensures every `ROLE_TOOL` message matches an earlier `ROLE_MODEL.toolCalls[].id`.
 * Any orphaned tool result (e.g. from client-side compaction or malformed history)
 * is downgraded to a `ROLE_USER` summary line and coalesced so the Language Server
 * never rejects the payload with `INVALID_ARGUMENT: tool_call_id does not match`.
 */
function sanitizeOrphanedToolMessages(
  messages: LsGetModelResponseMessage[],
): { messages: LsGetModelResponseMessage[]; downgradedCount: number } {
  const declaredToolCallIds = new Set<string>();
  let downgradedCount = 0;
  const normalized: LsGetModelResponseMessage[] = [];

  for (const msg of messages) {
    if (msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL" && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        if (tc.id) declaredToolCallIds.add(tc.id);
      }
      normalized.push(msg);
      continue;
    }
    if (
      msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL" &&
      (!msg.toolCallId || !declaredToolCallIds.has(msg.toolCallId))
    ) {
      downgradedCount++;
      normalized.push({
        role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER",
        text: formatFoldedMessage(msg),
      });
      continue;
    }
    normalized.push(msg);
  }

  if (downgradedCount === 0) {
    return { messages, downgradedCount: 0 };
  }
  return {
    messages: coalesceAdjacentMessages(normalized),
    downgradedCount,
  };
}

/**
 * Folds histories longer than the Language Server's 256-message cap into a
 * single leading summary so the wire payload is always accepted.
 *
 * This is intentionally lossy: folded user/model texts are truncated to 400
 * chars (tool results to 200) and the summary is capped at
 * `AGY_FOLDED_SUMMARY_MAX_CHARS`, keeping only its newest tail. The first user
 * turn is folded into the summary like every other folded message; it is not
 * preserved as its own intact message. Model→tool batches are folded as one
 * unit so no `ROLE_TOOL` message is orphaned from its `toolCalls`. A single
 * batch larger than the cap itself (e.g. >254 parallel tool calls in one turn)
 * collapses entirely into the summary.
 */
function fitMessagesToLimit(
  messages: LsGetModelResponseMessage[],
  maxMessages = AGY_MAX_MESSAGES,
): { messages: LsGetModelResponseMessage[]; foldedCount: number } {
  if (messages.length <= maxMessages) {
    return { messages, foldedCount: 0 };
  }

  const units = groupTurnUnits(messages);
  let remainingCount = messages.length;
  let startUnit = 0;
  const extraSlotFor = (idx: number): number =>
    units[idx]?.[0]?.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER" ? 0 : 1;

  while (
    startUnit < units.length - 1 &&
    extraSlotFor(startUnit) + remainingCount > maxMessages
  ) {
    remainingCount -= units[startUnit].length;
    startUnit++;
  }

  // If the single remaining unit itself exceeds maxMessages (e.g. >256 parallel tool items),
  // fold everything into the summary turn so the wire count never exceeds maxMessages.
  if (
    startUnit < units.length &&
    extraSlotFor(startUnit) + remainingCount > maxMessages
  ) {
    startUnit = units.length;
  }

  const foldedMessages = units.slice(0, startUnit).flat();
  const tail = units.slice(startUnit).flat();
  let summaryBody = foldedMessages.map(formatFoldedMessage).join("\n");
  if (summaryBody.length > AGY_FOLDED_SUMMARY_MAX_CHARS) {
    summaryBody = `... [older history truncated]\n${summaryBody.slice(-AGY_FOLDED_SUMMARY_MAX_CHARS)}`;
  }
  const summaryText = `[Earlier conversation history (${foldedMessages.length} messages folded to fit the ${maxMessages}-message limit):\n${summaryBody}\n]`;

  if (tail[0]?.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER") {
    const mergedText = joinOptionalText(summaryText, tail[0].text);
    const updatedHead: LsGetModelResponseMessage = {
      ...tail[0],
      ...(mergedText !== undefined ? { text: mergedText } : {}),
    };
    return {
      messages: [updatedHead, ...tail.slice(1)],
      foldedCount: foldedMessages.length,
    };
  }

  return {
    messages: [
      { role: "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER", text: summaryText },
      ...tail,
    ],
    foldedCount: foldedMessages.length,
  };
}

export function buildGetModelResponseRequest(
  body: RequestBody,
  modelEnum: string | number,
): { request: LsGetModelResponseRequest; canStream: boolean } {
  const inner = isRecord(body.request) ? body.request : {};
  const systemPrompt = isRecord(inner.systemInstruction)
    ? extractTextParts(inner.systemInstruction.parts)
    : typeof inner.systemInstruction === "string"
      ? inner.systemInstruction
      : "";

  const messages = translateContents(inner.contents);
  const tools = translateTools(inner.tools);
  const toolChoice = translateToolChoice(inner.toolConfig);
  const thinkingLevel = resolveThinkingLevel(inner, body.model);
  const conversationId =
    typeof inner.sessionId === "string" && inner.sessionId.trim()
      ? inner.sessionId.trim()
      : undefined;

  const hasToolHistory = messages.some(
    (m) =>
      m.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL" ||
      (Array.isArray(m.toolCalls) && m.toolCalls.length > 0),
  );
  // language_server enforces: "tool messages and tool calls are not supported by StreamModelResponse"
  const canStream = tools.length === 0 && !hasToolHistory;

  const request: LsGetModelResponseRequest = {
    model: modelEnum,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(messages.length > 0 ? { messages } : { prompt: "" }),
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };

  return { request, canStream };
}

export function mapStopReasonToGeminiFinishReason(stopReason?: string): string {
  switch (stopReason) {
    case "STOP_REASON_MAX_TOKENS":
      return "MAX_TOKENS";
    case "STOP_REASON_CONTENT_FILTER":
      return "SAFETY";
    default:
      return "STOP";
  }
}

function toInt(val: number | string | undefined): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim()) {
    const n = Number.parseInt(val, 10);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export function mapModelUsageToGeminiUsageMetadata(
  usage?: LsModelUsageStats,
): Record<string, number> | undefined {
  if (!usage) return undefined;
  const promptTokenCount = toInt(usage.inputTokens);
  const candidatesTokenCount = toInt(usage.outputTokens);
  const thoughtsTokenCount = toInt(usage.thinkingOutputTokens);
  const cachedContentTokenCount = toInt(usage.cacheReadTokens);
  if (
    promptTokenCount === 0 &&
    candidatesTokenCount === 0 &&
    thoughtsTokenCount === 0 &&
    cachedContentTokenCount === 0
  ) {
    return undefined;
  }
  return {
    promptTokenCount,
    candidatesTokenCount,
    ...(thoughtsTokenCount > 0 ? { thoughtsTokenCount } : {}),
    ...(cachedContentTokenCount > 0 ? { cachedContentTokenCount } : {}),
    totalTokenCount: promptTokenCount + candidatesTokenCount,
  };
}

function safeParseToolArgs(argumentsJson?: string): Record<string, unknown> {
  if (!argumentsJson || !argumentsJson.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw: argumentsJson };
  }
}

function buildGeminiSseFrameFromUnary(
  res: LsGetModelResponseResponse,
  fallbackModel: string,
): string {
  const parts: Array<Record<string, unknown>> = [];

  if (res.thinking) {
    parts.push({
      thought: true,
      text: res.thinking,
      ...(res.thinkingSignature ? { thoughtSignature: res.thinkingSignature } : {}),
    });
  }
  if (res.response) {
    parts.push({
      text: res.response,
      ...(!res.thinking && res.thinkingSignature
        ? { thoughtSignature: res.thinkingSignature }
        : {}),
    });
  }
  if (Array.isArray(res.toolCalls)) {
    for (const tc of res.toolCalls) {
      if (!tc.name) continue;
      parts.push({
        functionCall: {
          ...(tc.id ? { id: tc.id } : {}),
          name: tc.name,
          args: safeParseToolArgs(tc.argumentsJson),
        },
        ...(tc.thinkingSignature ? { thoughtSignature: tc.thinkingSignature } : {}),
      });
    }
  }
  if (parts.length === 0) {
    parts.push({ text: "" });
  }

  const usageMetadata = mapModelUsageToGeminiUsageMetadata(res.usage);
  const finishReason = mapStopReasonToGeminiFinishReason(res.stopReason);
  const modelVersion =
    typeof res.servedModel === "string" && res.servedModel
      ? res.servedModel
      : fallbackModel;

  const eventPayload = {
    response: {
      candidates: [
        {
          content: { role: "model", parts },
          finishReason,
          index: 0,
        },
      ],
      ...(usageMetadata ? { usageMetadata } : {}),
      modelVersion,
    },
  };

  return `data: ${JSON.stringify(eventPayload)}\n\n`;
}

export function createGeminiSseResponseFromUnary(
  res: LsGetModelResponseResponse,
  fallbackModel: string,
): Response {
  return new Response(buildGeminiSseFrameFromUnary(res, fallbackModel), {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

/**
 * Wrap an in-flight unary `GetModelResponse` promise inside a streaming SSE
 * Response so downstream proxies can flush HTTP 200 headers and SSE keepalives
 * immediately while long-thinking tool calls finish.
 */
export function createDeferredGeminiSseResponseFromUnary(
  rpcPromise: Promise<LsGetModelResponseResponse>,
  fallbackModel: string,
  onDone?: () => void,
  onCancel?: () => void,
): Response {
  const encoder = new TextEncoder();
  let settled = false;
  let cancelled = false;
  const markDone = () => {
    if (!settled) {
      settled = true;
      onDone?.();
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // Emit an immediate SSE keepalive once pre-header grace expires so
      // downstream proxies receive HTTP 200 body bytes without waiting for RPC completion.
      controller.enqueue(encoder.encode(": keepalive\n\n"));
      try {
        const res = await rpcPromise;
        if (cancelled) return;
        controller.enqueue(encoder.encode(buildGeminiSseFrameFromUnary(res, fallbackModel)));
        controller.close();
      } catch (err) {
        if (!cancelled) {
          controller.error(err);
        }
      } finally {
        markDone();
      }
    },
    async cancel() {
      cancelled = true;
      try {
        onCancel?.();
      } catch {
        // ignore cancel hook errors
      }
      await rpcPromise.catch(() => undefined);
      markDone();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

export function createGeminiSseResponseFromStream(
  frames: AsyncIterable<LsStreamModelResponseFrame>,
  fallbackModel: string,
  onDone?: () => void,
  onCancel?: () => void,
): Response {
  const encoder = new TextEncoder();
  const iterator = frames[Symbol.asyncIterator]();
  let settled = false;
  let cancelled = false;
  let loopStarted = false;
  let resolveLoopDone!: () => void;
  const loopDone = new Promise<void>((resolve) => {
    resolveLoopDone = resolve;
  });
  let closePromise: Promise<void> | null = null;
  const closeIterator = (): Promise<void> => {
    if (!closePromise) {
      closePromise = Promise.resolve()
        .then(() => iterator.return?.())
        .then(() => undefined)
        .catch(() => undefined);
    }
    return closePromise;
  };
  const markDone = () => {
    if (!settled) {
      settled = true;
      onDone?.();
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      loopStarted = true;
      let emittedAny = false;
      try {
        while (!cancelled) {
          const next = await iterator.next();
          if (next.done || cancelled) break;
          const frame = next.value;
          const parts: Array<Record<string, unknown>> = [];
          if (frame.deltaThinking) {
            parts.push({ thought: true, text: frame.deltaThinking });
          }
          if (frame.deltaText) {
            parts.push({ text: frame.deltaText });
          }
          const hasStop = Boolean(
            frame.stopReason && frame.stopReason !== "STOP_REASON_UNSPECIFIED",
          );
          if (parts.length === 0 && !hasStop) continue;

          emittedAny = true;
          const candidate: Record<string, unknown> = {
            content: { role: "model", parts },
            index: 0,
            ...(hasStop
              ? { finishReason: mapStopReasonToGeminiFinishReason(frame.stopReason) }
              : {}),
          };
          const payload = {
            response: {
              candidates: [candidate],
              modelVersion: fallbackModel,
            },
          };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        }

        if (!cancelled) {
          if (!emittedAny) {
            const fallbackPayload = {
              response: {
                candidates: [
                  {
                    content: { role: "model", parts: [{ text: "" }] },
                    finishReason: "STOP",
                    index: 0,
                  },
                ],
                modelVersion: fallbackModel,
              },
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(fallbackPayload)}\n\n`));
          }
          controller.close();
        }
      } catch (err) {
        if (!cancelled) {
          controller.error(err);
        }
      } finally {
        await closeIterator();
        resolveLoopDone();
        markDone();
      }
    },
    async cancel() {
      cancelled = true;
      try {
        onCancel?.();
      } catch {
        // ignore cancel hook errors
      }
      await closeIterator();
      if (loopStarted) {
        await loopDone;
      }
      markDone();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}
