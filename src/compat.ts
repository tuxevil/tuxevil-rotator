import {
  COMPACT_SESSION_REQUIRED,
  conversationFingerprint,
  extractConversationSessionId,
} from "./conversation-guard.js";
import { gateOllamaOutput } from "./ollama-output-gate.js";
import { markEmptyAutoOutput } from "./auto-output-health.js";
import { classifyAccessObservation } from "./access-evidence.js";
import { getCachedOllamaContextWindow } from "./providers/ollama/context-window.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  type CompressionHeaderOptions,
  buildRotatorResponseHeaders,
} from "./response-headers.js";
import {
  applyPromptCompression,
  parseCompressionMode,
  type CompressionStats,
} from "./compression/index.js";
import { idempotencyManager } from "./idempotency.js";
import { requireAdmin, isSameOriginRequest } from "./admin-auth.js";
import {
  authenticateVirtualKey,
  isVirtualKeyModelAllowed,
  sendAuthErrorResponse,
} from "./key-auth.js";
import { logSpend } from "./spend-logger.js";
import { hashKey } from "./virtual-keys.js";
import { PayloadTooLargeError, readLimitedBody } from "./body-limit.js";
import { logger, redactSensitive } from "./logger.js";
import {
  createStreamIdleGuard,
  startSseKeepalive,
  waitForResponseDrain,
} from "./stream-guards.js";
import type { AccountRotator } from "./rotator.js";
import {
  attachClientAbortController,
  withRotation,
  flattenHeaders,
  type RequestBody,
  type RotationAttemptContext,
  type RotationOutcome,
} from "./proxy.js";
import { getEffortRouting } from "./types.js";
import {
  isRecord,
  sanitizeGeminiSchema,
  sanitizeClaudeViaGeminiSchema,
} from "./compat/schema-sanitizer.js";
import {
  getEffectiveAntigravityModels,
  type CompatModelEntry,
} from "./providers/google-antigravity/catalog.js";
import { agyModelCatalog } from "./providers/antigravity-agy/catalog.js";
import { ANTIGRAVITY_AGY_PROVIDER_ID } from "./providers/antigravity-agy/identity.js";
import { AgyRpcError } from "./providers/antigravity-agy/ls-client.js";
import {
  DEFAULT_MODEL_SPECS,
  setModelSpecsOverride,
  getActiveModelSpecs,
  getModelFamily,
  getModelSpec,
  isThinkingModel,
} from "./compat/model-specs.js";
import type { ModelSpec } from "./compat/model-specs.js";
import {
  responsesStore,
  makeCompatId,
  getStoredResponse,
  setStoredResponse,
  resetResponsesStoreForTests,
  loadResponsesStore,
  flushResponsesStore,
  cacheThoughtSignature,
} from "./compat/cache.js";
import {
  normalizeOpenAIChatCompletionRequest,
  normalizeOpenAIResponsesRequest,
  normalizeAnthropicMessagesRequest,
  convertResponsesToChatRequest,
  openAIToAntigravityBody,
  anthropicToAntigravityBody,
  convertAnthropicToolsToOpenAI,
  convertAnthropicToolChoice,
  convertAnthropicMessagesToOpenAI,
  extractText,
  validateOpenAIChatCompletionRequest,
  validateOpenAIResponsesRequest,
  validateAnthropicMessagesRequest,
  buildResponsesResponse,
  saveResponsesEntry,
  toolArgumentsToObject,
  geminiResponsePartToCompat,
  isTieredEffortModel,
  isImageGenerationModel,
} from "./providers/google-antigravity/translators.js";
import {
  openAIToOllamaBody,
  anthropicToOllamaBody,
  parseOllamaNdjson,
} from "./providers/ollama/translators.js";
import {
  excludeModelsOwnedByActiveProviders,
  getOpenCodeZenModels,
  isOpenCodeZenModel,
  type OpenCodeZenModelSpec,
} from "./providers/opencode-zen/catalog.js";
import { OPENCODE_ZEN_PROVIDER_ID } from "./providers/opencode-zen/index.js";
import type {
  ChatMessage,
  OpenAITool,
  OpenAIToolCall,
  OpenAIToolChoice,
  OpenAIChatCompletionRequest,
  OpenAIResponsesRequest,
  AnthropicMessagesRequest,
  CompatCompletion,
  ResponsesConversionResult,
} from "./providers/google-antigravity/translators.js";
import {
  isCodexRequestModel,
  isCodexProviderModelId,
  getCodexModels,
} from "./providers/openai-codex/catalog.js";
import { serveCodexChat, serveCodexResponses } from "./providers/openai-codex/compat.js";
import {
  selectAutoRoutingTarget,
  type AutoRoutingCatalogEntry,
  type AutoRoutingRoute,
} from "./auto-routing.js";
import {
  isModelServed,
  isProviderTurnedOff,
  isRequestOff,
  modelOffMessage,
  resolveModelRoute,
  type ModelCatalogSource,
} from "./model-catalog.js";

function isCodexModelForRotator(rotator: AccountRotator, model: string): boolean {
  if (isCodexRequestModel(model)) return true;
  if (!isCodexProviderModelId(model)) return false;
  try {
    return rotator.getCodexModels?.().includes(model) ?? false;
  } catch {
    return false;
  }
}

function isAutoModel(model: string): boolean {
  return model.trim().toLowerCase() === "auto";
}

type CompatRoute =
  | { off: true }
  | { off: false; providerId: string; pinned: boolean; modelId?: string };

/**
 * Provider for a request that names a model. Ids a provider lists follow the
 * Models page (provider order, switches) and are pinned to that provider; other
 * ids keep the long-standing checks: Codex, Zen, Ollama, then Antigravity.
 */
function compatRoute(rotator: AccountRotator, model: string): CompatRoute {
  const route = resolveModelRoute(rotator, model);
  if (route.kind === "off") return { off: true };
  if (route.kind === "provider") {
    // Ids match case-insensitively; send the provider's own casing upstream.
    const sameId = route.modelId.toLowerCase() === model.toLowerCase();
    return { off: false, providerId: route.providerId, pinned: true, ...(sameId ? { modelId: route.modelId } : {}) };
  }
  if (isCodexModelForRotator(rotator, model)) return { off: false, providerId: "openai-codex", pinned: false };
  if (isOpenCodeZenModel(model)) return { off: false, providerId: OPENCODE_ZEN_PROVIDER_ID, pinned: false };
  if (rotator?.getOllamaModels?.().includes(model)) return { off: false, providerId: "ollama", pinned: false };
  return { off: false, providerId: "google-antigravity", pinned: false };
}

/**
 * Wire format of an upstream response, from the provider that actually served
 * it. Zen output is normalized to Chat Completions by its forwarder.
 */
function upstreamFormat(context: RotationAttemptContext): "google" | "ollama" | "opencode-zen" {
  if (context.providerId === OPENCODE_ZEN_PROVIDER_ID) return "opencode-zen";
  if (context.providerId === "ollama") return "ollama";
  return "google";
}

function openAIModelOff(res: ServerResponse, model: string): void {
  writeJson(res, 404, {
    error: {
      message: modelOffMessage(model),
      type: "invalid_request_error",
      param: "model",
      code: "model_not_found",
    },
  });
}

function authorizeResolvedAutoModel(
  res: ServerResponse,
  auth: Awaited<ReturnType<typeof authenticateVirtualKey>>,
  model: string,
): boolean {
  if (isVirtualKeyModelAllowed(auth.key, model)) return true;
  sendAuthErrorResponse(res, {
    authenticated: false,
    key: auth.key,
    rawKey: auth.rawKey,
    error: `Model '${model}' is not allowed for this Virtual Key`,
    statusCode: 403,
  });
  return false;
}

function buildAutoRoutingCatalog(
  rotator: AccountRotator,
  route: AutoRoutingRoute,
  excludedCandidates: ReadonlySet<string> = new Set(),
): AutoRoutingCatalogEntry[] {
  return buildAllAutoRoutingCandidates(rotator, route).filter((entry) =>
    isModelServed(rotator, entry.providerId, entry.modelId) &&
    !excludedCandidates.has(autoCandidateKey(entry.providerId, entry.modelId)),
  );
}

function autoCandidateKey(providerId: string, modelId: string): string {
  return JSON.stringify([providerId, modelId]);
}

/**
 * Zen models minus ids an active Codex or Ollama account already serves.
 *
 * The default provider order puts Zen first, so without this filter the live
 * catalog would silently move `gpt-5.6-*`/`gpt-6-*` or `kimi-k3` traffic to
 * paid Zen. When the sibling provider is inactive, the Zen copy stays.
 */
function servableOpenCodeZenModels(
  rotator: Pick<AccountRotator, "hasActiveProvider" | "getOllamaModels"> | undefined,
): OpenCodeZenModelSpec[] {
  const codexActive = rotator?.hasActiveProvider?.("openai-codex") ?? false;
  const ollamaActive = rotator?.hasActiveProvider?.("ollama") ?? false;
  const codexModels = codexActive && rotator
    ? getCodexModels()
        .map((model) => model.id)
        .filter((id) => isModelServed(rotator, "openai-codex", id))
    : [];
  const ollamaModels = ollamaActive && rotator
    ? (rotator.getOllamaModels?.() ?? []).filter((id) =>
        isModelServed(rotator, "ollama", id),
      )
    : [];
  return excludeModelsOwnedByActiveProviders(getOpenCodeZenModels(), {
    activeProviders: [
      ...(codexActive ? ["openai-codex"] : []),
      ...(ollamaActive ? ["ollama"] : []),
    ],
    codexModels,
    ollamaModels,
  });
}

function buildAllAutoRoutingCandidates(
  rotator: AccountRotator,
  route: AutoRoutingRoute,
): AutoRoutingCatalogEntry[] {
  const catalog: AutoRoutingCatalogEntry[] = getEffectiveAntigravityModels()
    .filter((model) => !["whisper-1", "proactive-observer", "proactive-observer-v10", "models/proactive-observer-v10"].includes(model.id.toLowerCase()))
    .map((model) => ({
      providerId: "google-antigravity",
      modelId: model.id,
      contextWindow: model.ctx,
      multimodal: model.multimodal,
      tools: model.tools,
      reasoning: model.isThinking,
      family: model.family,
    }));
  if (route === "gemini") return catalog;

  const codexCatalog = new Map(getCodexModels().map((model) => [model.id, model]));
  for (const modelId of route === "anthropic" ? [] : rotator.getCodexModels?.() ?? []) {
    const model = codexCatalog.get(modelId);
    catalog.push({
      providerId: "openai-codex",
      modelId,
      contextWindow: model?.contextWindow ?? 1_050_000,
      multimodal: model?.multimodal ?? true,
      tools: model?.tools ?? true,
      reasoning: model?.reasoning ?? true,
      family: "openai-codex",
    });
  }
  for (const modelId of rotator.getOllamaModels?.() ?? []) {
    catalog.push({
      providerId: "ollama",
      modelId,
      contextWindow: getCachedOllamaContextWindow(modelId),
      multimodal: false,
      tools: true,
      reasoning: false,
      responses: true,
      family: "ollama-cloud",
    });
  }
  for (const modelId of rotator.getAgyModels?.() ?? []) {
    const entry = agyModelCatalog.getModel(modelId);
    catalog.push({
      providerId: "antigravity-agy",
      modelId,
      contextWindow: entry?.contextWindow ?? 1_048_576,
      multimodal: entry?.supportsImages ?? true,
      tools: true,
      reasoning: true,
      family: "antigravity-agy",
    });
  }
  for (const model of servableOpenCodeZenModels(rotator)) {
    catalog.push({
      providerId: OPENCODE_ZEN_PROVIDER_ID,
      modelId: model.id,
      contextWindow: model.contextWindow,
      multimodal: model.multimodal,
      tools: model.tools,
      reasoning: model.reasoning,
      responses: model.api === "responses",
      family: "opencode-zen",
    });
  }
  return catalog;
}

async function resolveAutoModel(
  rotator: AccountRotator,
  route: AutoRoutingRoute,
  input: unknown,
  auth: Awaited<ReturnType<typeof authenticateVirtualKey>>,
  excludedCandidates: ReadonlySet<string> = new Set(),
): Promise<{
  model: string;
  providerId: string;
  mode: "typesafe" | "deterministic" | "shadow";
  confidence?: number;
  reason: string;
} | null> {
  const selection = await selectAutoRoutingTarget(
    rotator,
    buildAutoRoutingCatalog(rotator, route, excludedCandidates),
    { route, input, requestedModel: "auto", tenantId: auth.key?.tokenHash ?? "anonymous", isModelAllowed: (model) => isVirtualKeyModelAllowed(auth.key, model) },
  );
  if (!selection) return null;
  return {
    model: selection.candidate.modelId,
    providerId: selection.candidate.providerId,
    mode: selection.mode,
    confidence: selection.confidence,
    reason: selection.reason,
  };
}

export {
  isRecord,
  sanitizeGeminiSchema,
  sanitizeClaudeViaGeminiSchema,
  DEFAULT_MODEL_SPECS,
  setModelSpecsOverride,
  getActiveModelSpecs,
  getModelFamily,
  getModelSpec,
  isThinkingModel,
  resetResponsesStoreForTests,
  loadResponsesStore,
  flushResponsesStore,
  normalizeOpenAIChatCompletionRequest,
  normalizeOpenAIResponsesRequest,
  normalizeAnthropicMessagesRequest,
  openAIToAntigravityBody,
  anthropicToAntigravityBody,
  validateOpenAIChatCompletionRequest,
  validateOpenAIResponsesRequest,
  validateAnthropicMessagesRequest,
  isCodexModelForRotator,
  isImageGenerationModel,
};
export type {
  ModelSpec,
  ChatMessage,
  OpenAITool,
  OpenAIToolCall,
  OpenAIToolChoice,
  OpenAIChatCompletionRequest,
  OpenAIResponsesRequest,
  AnthropicMessagesRequest,
  CompatCompletion,
};

const compatLogger = logger.child("compat");

const VALIDATION_LOG_MAX_CHARS = 200;

interface AgyStreamSession {
  id: string;
  created: number;
  stopKeepalive?: () => void;
}

export interface CompatStreamOptions {
  agySession?: AgyStreamSession;
  idleTimeoutMs?: number;
  backpressureTimeoutMs?: number;
  keepaliveIntervalMs?: number;
}

export function logValidationFailure(scope: string, payload: unknown): void {
  const truncated = redactSensitive(JSON.stringify(payload));
  const clipped =
    truncated.length > VALIDATION_LOG_MAX_CHARS
      ? `${truncated.slice(0, VALIDATION_LOG_MAX_CHARS)}…[+${truncated.length - VALIDATION_LOG_MAX_CHARS} chars]`
      : truncated;
  compatLogger.warn(`${scope}: ${clipped}`);
}

// Interfaces and types have been moved to src/providers/google-antigravity/translators.ts

// Response Output types

// Cache and stores have been moved to src/compat/cache.ts

// Helper and translation functions have been moved to src/providers/google-antigravity/translators.ts

export function anthropicToOpenAIChatRequest(
  input: AnthropicMessagesRequest,
): OpenAIChatCompletionRequest {
  const systemText =
    typeof input.system === "string"
      ? input.system
      : Array.isArray(input.system)
        ? extractText(input.system as ChatMessage["content"])
        : "";
  const tools = convertAnthropicToolsToOpenAI(input.tools);
  const toolChoice = convertAnthropicToolChoice(input.tool_choice);
  const convertedMessages = convertAnthropicMessagesToOpenAI(input.messages);
  return {
    model: input.model,
    stream: input.stream,
    temperature: input.temperature,
    max_tokens: input.max_tokens,
    tools: tools as OpenAIChatCompletionRequest["tools"],
    tool_choice: toolChoice as OpenAIChatCompletionRequest["tool_choice"],
    messages: [
      ...(systemText ? [{ role: "system" as const, content: systemText }] : []),
      ...convertedMessages,
    ],
  };
}

/**
 * The 409 that asks the client to compact the session. It never carries a
 * wait: the client compacts and retries at once, so Google's quota wait is not
 * forwarded. Returns null for any other failure.
 */
export function compactSessionResponse(
  status: number,
  errorText: string | undefined,
): { status: 409; body: Record<string, unknown>; headers: Record<string, string> } | null {
  if (status !== 409 || errorText?.split(";")[0]?.trim() !== COMPACT_SESSION_REQUIRED) return null;
  return {
    status: 409,
    body: {
      error: {
        message: "Conversation is linked to another account. Compact the session before retrying.",
        code: COMPACT_SESSION_REQUIRED,
      },
    },
    headers: {},
  };
}

function rateLimitMessage(seconds: number, sameAccountOnly = false): string {
  const reason = sameAccountOnly ? "Provider temporarily rate limited this request." : "Rate limit exceeded. All accounts cooling down.";
  return `${reason} Please wait ${seconds} seconds before retrying.`;
}

export function extractRetryAfterSeconds(errorText?: string): number | null {
  if (!errorText) return null;
  const match = errorText.match(/retryAfterMs=(\d+)/i);
  if (match) {
    const ms = parseInt(match[1], 10);
    return Math.max(1, Math.ceil(ms / 1000));
  }
  const secMatch = errorText.match(/(?:wait|retry in|after)\s+(\d+)\s*s/i);
  if (secMatch) {
    return Math.max(1, parseInt(secMatch[1], 10));
  }
  return null;
}

export function parseOpenAiJson(raw: string): CompatCompletion {
  let text = "";
  let thinkingText = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  let responseId: string | undefined;
  const toolCallsMap = new Map<string, OpenAIToolCall>();
  let toolCallIndex = 0;

  const trimmed = raw.trim();
  if (trimmed.startsWith("data:") || trimmed.includes("\ndata:")) {
    const lines = trimmed.split("\n");
    for (const line of lines) {
      const lineTrimmed = line.trim();
      if (!lineTrimmed.startsWith("data:")) continue;
      const payload = lineTrimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        if (isRecord(parsed.usage)) {
          if (typeof parsed.usage.prompt_tokens === "number") inputTokens = parsed.usage.prompt_tokens;
          if (typeof parsed.usage.completion_tokens === "number") outputTokens = parsed.usage.completion_tokens;
          if (isRecord(parsed.usage.prompt_tokens_details) && typeof parsed.usage.prompt_tokens_details.cached_tokens === "number") {
            cachedTokens = parsed.usage.prompt_tokens_details.cached_tokens;
          } else if (typeof parsed.usage.cached_tokens === "number") {
            cachedTokens = parsed.usage.cached_tokens;
          }
        }
        if (Array.isArray(parsed.choices) && parsed.choices.length > 0) {
          const choice = parsed.choices[0];
          if (isRecord(choice)) {
            const delta = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : {};
            if (typeof delta.reasoning_content === "string") {
              thinkingText += delta.reasoning_content;
            }
            if (typeof delta.content === "string") {
              text += delta.content;
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                if (!isRecord(tc) || !isRecord(tc.function)) continue;
                const tcIndex = typeof tc.index === "number" ? tc.index : 0;
                const key = String(tcIndex);
                let existing = toolCallsMap.get(key);
                if (!existing) {
                  const callId = typeof tc.id === "string" && tc.id ? tc.id : `call_${Date.now().toString(36)}_${toolCallIndex++}`;
                  const name = typeof tc.function.name === "string" && tc.function.name ? tc.function.name : "unknown";
                  existing = {
                    id: callId,
                    type: "function",
                    function: { name, arguments: "" },
                  };
                  toolCallsMap.set(key, existing);
                } else {
                  if (typeof tc.id === "string" && tc.id) existing.id = tc.id;
                  if (typeof tc.function.name === "string" && tc.function.name && existing.function.name === "unknown") {
                    existing.function.name = tc.function.name;
                  }
                }
                const argsDelta = typeof tc.function.arguments === "string" ? tc.function.arguments : "";
                if (argsDelta) {
                  existing.function.arguments += argsDelta;
                }
              }
            }
          }
        }
      } catch {
        // Ignore bad SSE line
      }
    }
  } else {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.id === "string") responseId = parsed.id;
      if (isRecord(parsed.usage)) {
        if (typeof parsed.usage.prompt_tokens === "number") inputTokens = parsed.usage.prompt_tokens;
        if (typeof parsed.usage.completion_tokens === "number") outputTokens = parsed.usage.completion_tokens;
        if (isRecord(parsed.usage.prompt_tokens_details) && typeof parsed.usage.prompt_tokens_details.cached_tokens === "number") {
          cachedTokens = parsed.usage.prompt_tokens_details.cached_tokens;
        } else if (typeof parsed.usage.cached_tokens === "number") {
          cachedTokens = parsed.usage.cached_tokens;
        }
      }
      if (Array.isArray(parsed.choices) && parsed.choices.length > 0) {
        const choice = parsed.choices[0];
        if (isRecord(choice) && isRecord(choice.message)) {
          const msg = choice.message;
          if (typeof msg.content === "string") {
            text = msg.content;
          }
          if (typeof msg.reasoning_content === "string") {
            thinkingText = msg.reasoning_content;
          }
          if (Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls) {
              if (!isRecord(tc) || !isRecord(tc.function)) continue;
              const name = typeof tc.function.name === "string" ? tc.function.name : "unknown";
              const args = typeof tc.function.arguments === "string"
                ? tc.function.arguments
                : JSON.stringify(tc.function.arguments ?? {});
              const callId = typeof tc.id === "string" ? tc.id : `call_${Date.now().toString(36)}_${toolCallIndex++}`;
              toolCallsMap.set(name + callId, {
                id: callId,
                type: "function",
                function: { name, arguments: args },
              });
            }
          }
        }
      }
    } catch {
      // Ignore invalid JSON
    }
  }

  return {
    text,
    thinkingText,
    inputTokens,
    outputTokens,
    cachedTokens,
    responseId,
    toolCalls: Array.from(toolCallsMap.values()),
  };
}

export function parseAntigravitySse(raw: string): CompatCompletion {
  const geminiParts: Record<string, unknown>[] = [];
  let text = "";
  let thinkingText = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  let responseId: string | undefined;
  let upstreamFinishReason: string | undefined;
  const toolCallsMap = new Map<string, OpenAIToolCall>();
  let toolCallIndex = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      const response = isRecord(parsed.response) ? parsed.response : parsed;
      if (!responseId && typeof response.responseId === "string")
        responseId = response.responseId;
      const candidates = Array.isArray(response.candidates)
        ? response.candidates
        : [];
      for (const candidate of candidates) {
        if (
          isRecord(candidate) &&
          typeof candidate.finishReason === "string" &&
          candidate.finishReason
        ) {
          upstreamFinishReason = candidate.finishReason;
        }
        if (
          !isRecord(candidate) ||
          !isRecord(candidate.content) ||
          !Array.isArray(candidate.content.parts)
        )
          continue;
        for (const rawPart of candidate.content.parts) {
          const part = geminiResponsePartToCompat(rawPart);
          if (!part) continue;
          if (isRecord(rawPart) && rawPart.thought !== true && typeof part.text === "string") {
            geminiParts.push(rawPart);
          }
          if (typeof part.text === "string") {
            // Route thought blocks separately from normal text
            if (part.thought === true) {
              thinkingText += part.text;
            } else {
              text += part.text;
            }
          } else if (isRecord(part.functionCall)) {
            // Gemini functionCall → OpenAI tool_call
            const fc = part.functionCall;
            const name = typeof fc.name === "string" ? fc.name : "unknown";
            const args = fc.args !== undefined ? JSON.stringify(fc.args) : "{}";
            const callId = `call_${Date.now().toString(36)}_${toolCallIndex++}`;
            // Cache thought_signature so we can re-inject it on the next turn
            if (
              typeof part.thoughtSignature === "string" &&
              part.thoughtSignature
            ) {
              cacheThoughtSignature(callId, part.thoughtSignature);
            }
            toolCallsMap.set(name + callId, {
              id: callId,
              type: "function",
              function: { name, arguments: args },
            });
          }
        }
      }
      const usage = isRecord(response.usageMetadata)
        ? response.usageMetadata
        : isRecord(response.usage)
          ? response.usage
          : null;
      if (usage) {
        if (typeof usage.promptTokenCount === "number")
          inputTokens = usage.promptTokenCount;
        if (typeof usage.candidatesTokenCount === "number")
          outputTokens = usage.candidatesTokenCount;
        if (typeof usage.cachedContentTokenCount === "number")
          cachedTokens = usage.cachedContentTokenCount;
        if (typeof usage.cached_tokens === "number")
          cachedTokens = usage.cached_tokens;
        if (typeof usage.input_tokens === "number")
          inputTokens = usage.input_tokens;
        if (typeof usage.output_tokens === "number")
          outputTokens = usage.output_tokens;
      }
    } catch {
      // Ignore malformed SSE lines from upstream; other chunks may still be valid.
    }
  }

  let parsedText = text;

  // Intercept legacy hallucinated format: [Tool call: name(args)]
  const legacyRegex = /\[Tool call:\s*([a-zA-Z0-9_-]+)\(([\s\S]*?)\)\]/g;
  let match;
  while ((match = legacyRegex.exec(parsedText)) !== null) {
    const name = match[1];
    const args = match[2].trim();
    const callId = `call_${Date.now().toString(36)}_${toolCallIndex++}`;
    toolCallsMap.set(name + callId, {
      id: callId,
      type: "function",
      function: { name, arguments: args },
    });
  }
  parsedText = parsedText.replace(legacyRegex, "");

  // Intercept new hallucinated XML format: <tool_call name="name">args</tool_call>
  const xmlRegex = /<tool_call name="([^"]+)">([\s\S]*?)<\/tool_call>/g;
  while ((match = xmlRegex.exec(parsedText)) !== null) {
    const name = match[1];
    const args = match[2].trim();
    const callId = `call_${Date.now().toString(36)}_${toolCallIndex++}`;
    toolCallsMap.set(name + callId, {
      id: callId,
      type: "function",
      function: { name, arguments: args },
    });
  }
  parsedText = parsedText.replace(xmlRegex, "");

  parsedText = parsedText.trim();

  const toolCalls =
    toolCallsMap.size > 0 ? [...toolCallsMap.values()] : undefined;
  return {
    text: parsedText,
    ...(geminiParts.length ? { geminiParts } : {}),
    thinkingText: thinkingText || undefined,
    inputTokens,
    outputTokens,
    cachedTokens,
    responseId,
    toolCalls,
    finishReason: upstreamFinishReason,
  };
}

function getCompressionHeaderOpts(
  stats?: CompressionStats | null,
): CompressionHeaderOptions | undefined {
  if (!stats) return undefined;
  return {
    mode: stats.mode,
    savedChars: stats.savedChars,
    savingsPercent: stats.savingsPercent,
  };
}

function writeJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
}

function writeResponsesEvent(
  res: ServerResponse,
  payload: Record<string, unknown>,
): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function writeCompatStreamError(
  res: ServerResponse,
  format: "openai" | "anthropic",
  message: string,
): void {
  if (format === "openai") {
    res.write(
      `data: ${JSON.stringify({ error: { message, type: "server_error" } })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    return;
  }
  res.write(
    `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message } })}\n\n`,
  );
}

function summarizeCompatRequest(body: RequestBody): string {
  const request = isRecord(body.request) ? body.request : {};
  const contents = Array.isArray(request.contents) ? request.contents : [];
  const tools = Array.isArray(request.tools) ? request.tools.length : 0;
  const systemInstruction = isRecord(request.systemInstruction) ? "yes" : "no";
  return `model=${body.model} userAgent=${body.userAgent || "none"} turns=${contents.length} tools=${tools} systemInstruction=${systemInstruction}`;
}

function recordCompatOutcome(
  rotator: AccountRotator,
  body: RequestBody,
  context: RotationAttemptContext,
  statusCode: number,
  completion?: CompatCompletion,
  totalMs = Date.now() - context.requestStartMs,
  options?: {
    callType?: string;
    apiKeyHash?: string | null;
    requesterIp?: string | null;
    rawRequest?: unknown;
    rawResponse?: unknown;
  },
): void {
  const ttfbMs = completion?.firstByteMs ?? totalMs;
  rotator.recordLatency(context.displayModelKey, ttfbMs, totalMs);
  rotator.recordRequestLog({
    model: context.displayModelKey,
    account: context.label,
    statusCode,
    ttfbMs,
    totalMs,
    inputTokens: completion?.inputTokens ?? 0,
    outputTokens: completion?.outputTokens ?? 0,
  });
  rotator.recordProxyEvent(
    `[${context.requestId}] COMPAT END account=${context.label} model=${context.displayModelKey} status=${statusCode} ttfbMs=${ttfbMs} totalMs=${totalMs} inTokens=${completion?.inputTokens ?? 0} outTokens=${completion?.outputTokens ?? 0}`,
    "info",
  );
  logSpend({
    requestId: context.requestId,
    apiKeyHash: options?.apiKeyHash || null,
    model: context.displayModelKey,
    accountEmail: context.label,
    callType: options?.callType || "compat",
    status: statusCode >= 200 && statusCode < 300 ? "success" : "failure",
    promptTokens: completion?.inputTokens ?? 0,
    completionTokens: completion?.outputTokens ?? 0,
    totalTokens: (completion?.inputTokens ?? 0) + (completion?.outputTokens ?? 0),
    startTime: new Date(context.requestStartMs).toISOString(),
    endTime: new Date().toISOString(),
    ttfbMs,
    durationMs: totalMs,
    requestMessages: options?.rawRequest || body.request || body,
    responseContent:
      options?.rawResponse ||
      completion?.rawResponse ||
      (completion?.text ? { text: completion.text } : null),
    requesterIp: options?.requesterIp || null,
  });
}

function recordCompatFailure(
  rotator: AccountRotator,
  body: RequestBody,
  outcome: RotationOutcome<unknown>,
  startedAt: number,
  options?: {
    callType?: string;
    apiKeyHash?: string | null;
    requesterIp?: string | null;
    rawRequest?: unknown;
    rawResponse?: unknown;
  },
): void {
  if (outcome.ok) return;
  if (!outcome.context) {
    const model = body.displayModel || body.model;
    const durationMs = Date.now() - startedAt;
    rotator.recordRequestLog({ model, account: "No account", statusCode: outcome.status, ttfbMs: durationMs, totalMs: durationMs, inputTokens: 0, outputTokens: 0 });
    logSpend({
      apiKeyHash: options?.apiKeyHash || null, model, accountEmail: null,
      callType: options?.callType || "compat", status: "failure", promptTokens: 0, completionTokens: 0,
      startTime: new Date(startedAt).toISOString(), endTime: new Date().toISOString(),
      ttfbMs: durationMs, durationMs, requestMessages: options?.rawRequest || body.request || body,
      responseContent: null, requesterIp: options?.requesterIp || null,
      metadata: { statusCode: outcome.status, stage: "admission" },
    });
    return;
  }
  recordCompatOutcome(
    rotator,
    body,
    outcome.context,
    outcome.status,
    undefined,
    outcome.totalMs,
    options,
  );
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  try {
    const body = await readLimitedBody(req);
    return JSON.parse(body.toString("utf-8"));
  } catch (err) {
    if (err instanceof PayloadTooLargeError) throw err;
    throw new Error("Invalid JSON body", { cause: err });
  }
}

export async function streamCompatSse(
  body: unknown,
  req: IncomingMessage,
  res: ServerResponse,
  model: string,
  format: "openai" | "anthropic",
  context?: RotationAttemptContext,
  rotator?: AccountRotator,
  compressionStats?: CompressionStats | null,
  upstream: "google" | "ollama" | "opencode-zen" = "google",
  options: CompatStreamOptions = {},
): Promise<CompatCompletion> {
  const nodeStream = Readable.fromWeb(
    body as import("node:stream/web").ReadableStream,
  );
  let text = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  const streamStartMs = Date.now();
  let firstByteMs: number | undefined;
  let responseId: string | undefined;
  let toolCallIndex = 0;

  const session = options.agySession;
  const created = session?.created ?? Math.floor(Date.now() / 1000);
  const id = session?.id ?? `${format === "openai" ? "chatcmpl-" : "msg_"}${Date.now().toString(36)}`;

  const openaiToolCalls: OpenAIToolCall[] = [];
  let anthropicActiveBlockIndex = -1;
  let anthropicActiveBlockType: "thinking" | "text" | null = null;
  let anthropicHasToolUse = false;
  const anthropicToolCalls: OpenAIToolCall[] = [];

  const rotatorHeaders = buildRotatorResponseHeaders({
    accountLabel: context?.label,
    model,
    requestedModel: context?.requestedModel,
    selectedProvider: context?.providerId,
    modelSelection: context?.selectionMode,
    selectionConfidence: context?.selectionConfidence,
    selectionReason: context?.selectionReason,
    ttfbMs: Date.now() - (context?.requestStartMs ?? streamStartMs),
    healthScore: context?.account?.healthScore,
    routingPolicy: rotator?.getConfig?.()?.routingPolicy || "timer-first",
    retries: context?.retries,
    compression: getCompressionHeaderOpts(compressionStats),
  });

  // AGY may reject after keepalive headers but before the first model delta.
  if (!session?.stopKeepalive) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...rotatorHeaders,
    });
    if (format === "openai") {
      res.write(
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
      );
    } else if (format === "anthropic") {
      res.write(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`,
      );
    }
  }
  const stopKeepalive = session?.stopKeepalive ?? startSseKeepalive(
    res,
    options.keepaliveIntervalMs ?? rotator?.getConfig?.()?.sseKeepaliveIntervalMs,
  );
  if (session) session.stopKeepalive = stopKeepalive;
  let emittedModelOutput = false;

  let tailBuffer = "";
  let reqClosed = false;
  let streamError: string | undefined;
  let upstreamFinishReason: string | undefined;
  interface OpenAiStreamingToolState {
    id: string;
    name: string;
    arguments: string;
    anthropicBlockIndex?: number;
    anthropicStarted?: boolean;
    openaiToolCallIndex: number;
  }
  const openAiStreamingTools = new Map<number, OpenAiStreamingToolState>();
  let ollamaChunks = 0, ollamaThinkingChars = 0, ollamaContentChars = 0, ollamaRawToolCalls = 0;
  let ollamaTerminal = false;
  const emitOllamaLine = (line: string): void => {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      ollamaChunks++;
      if (parsed.done === true) {
        ollamaTerminal = true;
        if (typeof parsed.prompt_eval_count === "number")
          inputTokens = parsed.prompt_eval_count;
        if (typeof parsed.eval_count === "number")
          outputTokens = parsed.eval_count;
      }
      const message = isRecord(parsed.message) ? parsed.message : null;
      if (!message) return;
      ollamaThinkingChars += typeof message.thinking === "string" ? message.thinking.length : 0;
      ollamaContentChars += typeof message.content === "string" ? message.content.length : 0;
      ollamaRawToolCalls += Array.isArray(message.tool_calls) ? message.tool_calls.length : 0;
      const deltaText =
        typeof message.content === "string" ? message.content : "";
      if (deltaText) {
        text += deltaText;
        if (format === "openai") {
          res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: deltaText }, finish_reason: null }] })}\n\n`);
        } else {
          if (anthropicActiveBlockType !== "text") {
            if (anthropicActiveBlockType === "thinking") {
              res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`);
              anthropicActiveBlockIndex = 1;
            } else {
              anthropicActiveBlockIndex = 0;
            }
            anthropicActiveBlockType = "text";
            res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: anthropicActiveBlockIndex, content_block: { type: "text", text: "" } })}\n\n`);
          }
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: anthropicActiveBlockIndex, delta: { type: "text_delta", text: deltaText } })}\n\n`);
        }
      }
      if (Array.isArray(message.tool_calls)) {
        for (const tc of message.tool_calls) {
          if (!isRecord(tc) || !isRecord(tc.function)) continue;
          const name =
            typeof tc.function.name === "string" ? tc.function.name : "unknown";
          const args =
            typeof tc.function.arguments === "string"
              ? tc.function.arguments
              : JSON.stringify(tc.function.arguments ?? {});
          const callId = `call_${Date.now().toString(36)}_${toolCallIndex++}`;
          if (format === "openai") {
            openaiToolCalls.push({
              id: callId,
              type: "function",
              function: { name, arguments: args },
            });
            res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: toolCallIndex - 1, id: callId, type: "function", function: { name, arguments: args } }] }, finish_reason: null }] })}\n\n`);
          } else {
            if (anthropicActiveBlockType !== null) {
              res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`);
              anthropicActiveBlockType = null;
            }
            anthropicActiveBlockIndex++;
            anthropicHasToolUse = true;
            anthropicToolCalls.push({
              id: callId,
              type: "function",
              function: { name, arguments: args },
            });
            let parsedInput: unknown;
            try {
              parsedInput = JSON.parse(args);
            } catch {
              parsedInput = {};
            }
            res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: anthropicActiveBlockIndex, content_block: { type: "tool_use", id: callId, name, input: {} } })}\n\n`);
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: anthropicActiveBlockIndex, delta: { type: "input_json_delta", partial_json: JSON.stringify(parsedInput) } })}\n\n`);
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`);
          }
        }
      }
    } catch {
      // Ignore malformed NDJSON lines
    }
  };
  const emitOpenAiSseLine = (line: string): void => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (!isRecord(parsed)) return;

      if (isRecord(parsed.usage)) {
        if (typeof parsed.usage.prompt_tokens === "number") inputTokens = parsed.usage.prompt_tokens;
        if (typeof parsed.usage.completion_tokens === "number") outputTokens = parsed.usage.completion_tokens;
        if (isRecord(parsed.usage.prompt_tokens_details) && typeof parsed.usage.prompt_tokens_details.cached_tokens === "number") {
          cachedTokens = parsed.usage.prompt_tokens_details.cached_tokens;
        } else if (typeof parsed.usage.cached_tokens === "number") {
          cachedTokens = parsed.usage.cached_tokens;
        }
      }

      if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) return;
      const choice = parsed.choices[0];
      if (!isRecord(choice)) return;

      const delta = isRecord(choice.delta) ? choice.delta : {};
      const reasoningText = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
      const deltaText = typeof delta.content === "string" ? delta.content : "";

      if (reasoningText) {
        if (format === "openai") {
          res.write(
            `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { reasoning_content: reasoningText }, finish_reason: null }] })}\n\n`,
          );
        } else {
          if (anthropicActiveBlockType !== "thinking") {
            if (anthropicActiveBlockType === "text") {
              res.write(
                `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`,
              );
            }
            anthropicActiveBlockIndex = 0;
            anthropicActiveBlockType = "thinking";
            res.write(
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: anthropicActiveBlockIndex, content_block: { type: "thinking", thinking: "" } })}\n\n`,
            );
          }
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: anthropicActiveBlockIndex, delta: { type: "thinking_delta", thinking: reasoningText } })}\n\n`,
          );
        }
      }

      if (deltaText) {
        text += deltaText;
        if (format === "openai") {
          res.write(
            `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: deltaText }, finish_reason: null }] })}\n\n`,
          );
        } else {
          if (anthropicActiveBlockType !== "text") {
            if (anthropicActiveBlockType === "thinking") {
              res.write(
                `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`,
              );
              anthropicActiveBlockIndex = 1;
            } else {
              anthropicActiveBlockIndex = 0;
            }
            anthropicActiveBlockType = "text";
            res.write(
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: anthropicActiveBlockIndex, content_block: { type: "text", text: "" } })}\n\n`,
            );
          }
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: anthropicActiveBlockIndex, delta: { type: "text_delta", text: deltaText } })}\n\n`,
          );
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (!isRecord(tc) || !isRecord(tc.function)) continue;
          const tcIndex = typeof tc.index === "number" ? tc.index : 0;
          let state = openAiStreamingTools.get(tcIndex);
          if (!state) {
            const callId = typeof tc.id === "string" && tc.id ? tc.id : `call_${Date.now().toString(36)}_${toolCallIndex++}`;
            const name = typeof tc.function.name === "string" && tc.function.name ? tc.function.name : "unknown";
            state = {
              id: callId,
              name,
              arguments: "",
              openaiToolCallIndex: toolCallIndex - 1,
            };
            openAiStreamingTools.set(tcIndex, state);
          } else {
            if (typeof tc.id === "string" && tc.id) state.id = tc.id;
            if (typeof tc.function.name === "string" && tc.function.name && state.name === "unknown") {
              state.name = tc.function.name;
            }
          }

          const argsDelta = typeof tc.function.arguments === "string" ? tc.function.arguments : "";
          if (argsDelta) {
            state.arguments += argsDelta;
          }

          if (format === "openai") {
            const existingRecord = openaiToolCalls.find((c) => c.id === state!.id);
            if (existingRecord) {
              existingRecord.function.name = state.name;
              existingRecord.function.arguments = state.arguments;
            } else {
              openaiToolCalls.push({
                id: state.id,
                type: "function",
                function: { name: state.name, arguments: state.arguments },
              });
            }

            res.write(
              `data: ${JSON.stringify({
                id,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: [{
                      index: tcIndex,
                      ...(tc.id ? { id: state.id } : {}),
                      ...(tc.type ? { type: "function" } : {}),
                      function: {
                        ...(tc.function.name ? { name: state.name } : {}),
                        arguments: argsDelta,
                      },
                    }],
                  },
                  finish_reason: null,
                }],
              })}\n\n`,
            );
          } else {
            if (!state.anthropicStarted) {
              if (anthropicActiveBlockType !== null) {
                res.write(
                  `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`,
                );
                anthropicActiveBlockType = null;
              }
              anthropicActiveBlockIndex++;
              state.anthropicBlockIndex = anthropicActiveBlockIndex;
              state.anthropicStarted = true;
              anthropicHasToolUse = true;

              anthropicToolCalls.push({
                id: state.id,
                type: "function",
                function: { name: state.name, arguments: state.arguments },
              });

              res.write(
                `event: content_block_start\ndata: ${JSON.stringify({
                  type: "content_block_start",
                  index: state.anthropicBlockIndex,
                  content_block: { type: "tool_use", id: state.id, name: state.name, input: {} },
                })}\n\n`,
              );
            } else {
              const rec = anthropicToolCalls.find((c) => c.id === state!.id);
              if (rec) {
                rec.function.name = state.name;
                rec.function.arguments = state.arguments;
              }
            }

            if (argsDelta) {
              res.write(
                `event: content_block_delta\ndata: ${JSON.stringify({
                  type: "content_block_delta",
                  index: state.anthropicBlockIndex,
                  delta: { type: "input_json_delta", partial_json: argsDelta },
                })}\n\n`,
              );
            }
          }
        }
      }
    } catch {
      // Ignore malformed SSE lines
    }
  };
  const closeUpstreamForClient = (): void => {
    reqClosed = true;
    if (!nodeStream.destroyed) nodeStream.destroy();
  };
  const onResClose = (): void => {
    if (!res.writableEnded) closeUpstreamForClient();
  };
  const responseEvents = res as {
    once?: (event: "close", listener: () => void) => unknown;
    off?: (event: "close", listener: () => void) => unknown;
  };
  req.once("aborted", closeUpstreamForClient);
  responseEvents.once?.("close", onResClose);
  const idleGuard = createStreamIdleGuard((error) => {
    streamError = error.message;
    if (!nodeStream.destroyed) nodeStream.destroy(error);
  }, options.idleTimeoutMs);

  const decoder = new StringDecoder("utf8");
  const processCompatLine = (line: string): void => {
    if (upstream === "ollama") {
      if (line) emitOllamaLine(line);
      return;
    }
    if (upstream === "opencode-zen") {
      if (line) emitOpenAiSseLine(line);
      return;
    }
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;

        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          const response = isRecord(parsed.response) ? parsed.response : parsed;
          if (!responseId && typeof response.responseId === "string")
            responseId = response.responseId;

            const candidates = Array.isArray(response.candidates)
              ? response.candidates
              : [];
            for (const candidate of candidates) {
            if (
              isRecord(candidate) &&
              typeof candidate.finishReason === "string" &&
              candidate.finishReason
            ) {
              upstreamFinishReason = candidate.finishReason;
            }
            if (
              !isRecord(candidate) ||
              !isRecord(candidate.content) ||
              !Array.isArray(candidate.content.parts)
            )
              continue;
            for (const rawPart of candidate.content.parts) {
              const part = geminiResponsePartToCompat(rawPart);
              if (!part) continue;
              if (typeof part.text === "string" && part.text) {
                emittedModelOutput = true;
                if (part.thought === true) {
                  // Thought block → reasoning_content (OpenAI) or thinking_delta (Anthropic)
                  if (format === "openai") {
                    res.write(
                      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { reasoning_content: part.text }, finish_reason: null }] })}\n\n`,
                    );
                  } else {
                    if (anthropicActiveBlockType !== "thinking") {
                      if (anthropicActiveBlockType === "text") {
                        res.write(
                          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`,
                        );
                      }
                      anthropicActiveBlockIndex = 0;
                      anthropicActiveBlockType = "thinking";
                      res.write(
                        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: anthropicActiveBlockIndex, content_block: { type: "thinking", thinking: "" } })}\n\n`,
                      );
                    }
                    res.write(
                      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: anthropicActiveBlockIndex, delta: { type: "thinking_delta", thinking: part.text } })}\n\n`,
                    );
                  }
                } else {
                  text += part.text;
                  if (format === "openai") {
                    res.write(
                      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: part.text }, finish_reason: null }] })}\n\n`,
                    );
                  } else {
                    if (anthropicActiveBlockType !== "text") {
                      if (anthropicActiveBlockType === "thinking") {
                        res.write(
                          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`,
                        );
                        anthropicActiveBlockIndex = 1;
                      } else {
                        anthropicActiveBlockIndex = 0;
                      }
                      anthropicActiveBlockType = "text";
                      res.write(
                        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: anthropicActiveBlockIndex, content_block: { type: "text", text: "" } })}\n\n`,
                      );
                    }
                    res.write(
                      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: anthropicActiveBlockIndex, delta: { type: "text_delta", text: part.text } })}\n\n`,
                    );
                  }
                }
              } else if (isRecord(part.functionCall)) {
                emittedModelOutput = true;
                const fc = part.functionCall;
                const name = typeof fc.name === "string" ? fc.name : "unknown";
                const args =
                  fc.args !== undefined ? JSON.stringify(fc.args) : "{}";
                const callId = `call_${Date.now().toString(36)}_${toolCallIndex++}`;
                // Cache thought_signature so we can re-inject it on the next turn
                if (
                  typeof part.thoughtSignature === "string" &&
                  part.thoughtSignature
                ) {
                  cacheThoughtSignature(callId, part.thoughtSignature);
                }
                if (format === "openai") {
                  openaiToolCalls.push({
                    id: callId,
                    type: "function",
                    function: { name, arguments: args },
                  });
                  res.write(
                    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: toolCallIndex - 1, id: callId, type: "function", function: { name, arguments: args } }] }, finish_reason: null }] })}\n\n`,
                  );
                } else {
                  // Close any active text/thinking block before emitting tool_use
                  if (anthropicActiveBlockType !== null) {
                    res.write(
                      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`,
                    );
                    anthropicActiveBlockType = null;
                  }
                  anthropicActiveBlockIndex++;
                  anthropicHasToolUse = true;
                  anthropicToolCalls.push({
                    id: callId,
                    type: "function",
                    function: { name, arguments: args },
                  });
                  let parsedInput: unknown;
                  try {
                    parsedInput = JSON.parse(args);
                  } catch {
                    parsedInput = {};
                  }
                  res.write(
                    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: anthropicActiveBlockIndex, content_block: { type: "tool_use", id: callId, name, input: {} } })}\n\n`,
                  );
                  res.write(
                    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: anthropicActiveBlockIndex, delta: { type: "input_json_delta", partial_json: JSON.stringify(parsedInput) } })}\n\n`,
                  );
                  res.write(
                    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`,
                  );
                }
              }
            }
          }
          const usage = isRecord(response.usageMetadata)
            ? response.usageMetadata
            : isRecord(response.usage)
              ? response.usage
              : null;
          if (usage) {
            if (typeof usage.promptTokenCount === "number")
              inputTokens = usage.promptTokenCount;
            if (typeof usage.candidatesTokenCount === "number")
              outputTokens = usage.candidatesTokenCount;
            if (typeof usage.cachedContentTokenCount === "number")
              cachedTokens = usage.cachedContentTokenCount;
            if (typeof usage.cached_tokens === "number")
              cachedTokens = usage.cached_tokens;
            if (typeof usage.input_tokens === "number")
              inputTokens = usage.input_tokens;
            if (typeof usage.output_tokens === "number")
              outputTokens = usage.output_tokens;
          }
        } catch {
          // Ignore malformed JSON chunks
        }
  };

  try {
    for await (const chunk of nodeStream) {
      if (reqClosed) {
        break;
      }
      idleGuard.reset();
      if (firstByteMs === undefined) firstByteMs = Date.now() - streamStartMs;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      tailBuffer += decoder.write(buf);
      let newlineIdx;
      while ((newlineIdx = tailBuffer.indexOf("\n")) >= 0) {
        const line = tailBuffer.slice(0, newlineIdx).trim();
        tailBuffer = tailBuffer.slice(newlineIdx + 1);
        processCompatLine(line);
      }
      await waitForResponseDrain(res, options.backpressureTimeoutMs);
    }
    if (!reqClosed) {
      tailBuffer += decoder.end();
      if (tailBuffer.length > 0) {
        for (const rawLine of tailBuffer.split("\n")) {
          const line = rawLine.trim();
          if (line) processCompatLine(line);
        }
        tailBuffer = "";
      }
    }
  } catch (err) {
    if (!reqClosed) {
      if (session && !emittedModelOutput && !res.destroyed && !res.writableEnded &&
          err instanceof AgyRpcError && err.httpStatus === 429) {
        throw err;
      }
      streamError ??= redactSensitive(String(err)).slice(0, 200);
      compatLogger.warn(
        `Stream read error: ${streamError}`,
      );
      if (!nodeStream.destroyed) nodeStream.destroy();
    }
  } finally {
    idleGuard.clear();
    if (!session) stopKeepalive();
    req.off("aborted", closeUpstreamForClient);
    responseEvents.off?.("close", onResClose);
  }

  if (upstream === "ollama" && !reqClosed && !streamError && !text.trim() && toolCallIndex === 0 && !anthropicHasToolUse) {
    streamError = "Ollama completed without a final answer or tool call";
    markEmptyAutoOutput("ollama", model);
    console.warn("[tuxevil-rotator]", JSON.stringify({ event: "empty-ollama-completion", model, chunks: ollamaChunks, terminalSeen: ollamaTerminal, upstreamContentChars: ollamaContentChars, upstreamThinkingChars: ollamaThinkingChars, upstreamToolCalls: ollamaRawToolCalls, convertedTextChars: text.length }));
  }
  if (!reqClosed && !res.writableEnded) {
    if (streamError) {
      writeCompatStreamError(res, format, streamError);
    } else if (format === "openai") {
      const openaiFinishReason =
        toolCallIndex > 0
          ? "tool_calls"
          : upstreamFinishReason === "MAX_TOKENS"
            ? "length"
            : upstreamFinishReason === "SAFETY"
              ? "content_filter"
              : "stop";
      res.write(
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: openaiFinishReason }] })}\n\n`,
      );
      // Emit a usage chunk so agents (hermes, openwebui, etc.) can display token statistics
      if (inputTokens > 0 || outputTokens > 0) {
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [],
            usage: {
              prompt_tokens: inputTokens,
              completion_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens,
              ...(cachedTokens !== undefined
                ? { prompt_tokens_details: { cached_tokens: cachedTokens } }
                : {}),
            },
          })}\n\n`,
        );
      }
      res.write("data: [DONE]\n\n");
    } else {
      if (anthropicActiveBlockType !== null) {
        res.write(
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicActiveBlockIndex })}\n\n`,
        );
      }
      for (const toolState of openAiStreamingTools.values()) {
        if (toolState.anthropicStarted) {
          res.write(
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: toolState.anthropicBlockIndex })}\n\n`,
          );
        }
      }
      const anthropicStopReason =
        anthropicHasToolUse
          ? "tool_use"
          : upstreamFinishReason === "MAX_TOKENS"
            ? "max_tokens"
            : "end_turn";
      // message_delta carries output_tokens; also include input_tokens so Hermes shows full context count
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: anthropicStopReason, stop_sequence: null },
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            ...(cachedTokens !== undefined
              ? { cache_read_input_tokens: cachedTokens }
              : {}),
          },
        })}\n\n`,
      );
      res.write(
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      );
    }
    res.end();
  }

  const collectedToolCalls =
    openaiToolCalls.length > 0
      ? openaiToolCalls
      : anthropicToolCalls.length > 0
        ? anthropicToolCalls
        : undefined;

  const rawResponse =
    format === "openai"
      ? {
          id,
          object: "chat.completion",
          created,
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: text || null,
                ...(collectedToolCalls ? { tool_calls: collectedToolCalls } : {}),
              },
              finish_reason: collectedToolCalls
                ? "tool_calls"
                : upstreamFinishReason === "MAX_TOKENS"
                  ? "length"
                  : upstreamFinishReason === "SAFETY"
                    ? "content_filter"
                    : "stop",
            },
          ],
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
            ...(cachedTokens !== undefined
              ? { prompt_tokens_details: { cached_tokens: cachedTokens } }
              : {}),
          },
        }
      : {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [
            ...(text ? [{ type: "text", text }] : []),
            ...(collectedToolCalls
              ? collectedToolCalls.map((tc) => ({
                  type: "tool_use",
                  id: tc.id,
                  name: tc.function.name,
                  input: toolArgumentsToObject(tc.function.arguments),
                }))
              : []),
          ],
          stop_reason: anthropicHasToolUse
            ? "tool_use"
            : upstreamFinishReason === "MAX_TOKENS"
              ? "max_tokens"
              : "end_turn",
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            ...(cachedTokens !== undefined
              ? { cache_read_input_tokens: cachedTokens }
              : {}),
          },
        };

  return {
    text,
    inputTokens,
    outputTokens,
    cachedTokens,
    firstByteMs,
    responseId,
    toolCalls: collectedToolCalls,
    rawResponse,
    streamError,
    finishReason: upstreamFinishReason,
    ...(reqClosed ? { aborted: true } : {}),
  };
}

export async function streamResponsesSse(
  body: unknown,
  req: IncomingMessage,
  res: ServerResponse,
  request: OpenAIResponsesRequest,
  responseId: string,
  previousResponseId: string | null,
  createdAt: number,
  context?: RotationAttemptContext,
  rotator?: AccountRotator,
  compressionStats?: CompressionStats | null,
  upstream: "google" | "ollama" | "opencode-zen" = "google",
  options: CompatStreamOptions = {},
): Promise<CompatCompletion> {
  const nodeStream = Readable.fromWeb(
    body as import("node:stream/web").ReadableStream,
  );
  let text = "";
  let thinkingText = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  const streamStartMs = Date.now();
  let firstByteMs: number | undefined;
  const toolCalls: OpenAIToolCall[] = [];
  let toolCallIndex = 0;
  let nextOutputIndex = 0;
  let messageOutputIndex = -1;
  let messageItemId = "";
  let reasoningOutputIndex = -1;
  let reasoningItemId = "";
  let reasoningDone = false;
  let reqClosed = false;
  let streamError: string | undefined;
  let upstreamFinishReason: string | undefined;
  const closeUpstreamForClient = (): void => {
    reqClosed = true;
    if (!nodeStream.destroyed) nodeStream.destroy();
  };
  const onResClose = (): void => {
    if (!res.writableEnded) closeUpstreamForClient();
  };
  const responseEvents = res as {
    once?: (event: "close", listener: () => void) => unknown;
    off?: (event: "close", listener: () => void) => unknown;
  };
  req.once("aborted", closeUpstreamForClient);
  responseEvents.once?.("close", onResClose);
  const idleGuard = createStreamIdleGuard((error) => {
    streamError = error.message;
    if (!nodeStream.destroyed) nodeStream.destroy(error);
  }, options.idleTimeoutMs);

  const rotatorHeaders = buildRotatorResponseHeaders({
    accountLabel: context?.label,
    model: request.model,
    requestedModel: context?.requestedModel,
    selectedProvider: context?.providerId,
    modelSelection: context?.selectionMode,
    selectionConfidence: context?.selectionConfidence,
    selectionReason: context?.selectionReason,
    ttfbMs: Date.now() - (context?.requestStartMs ?? streamStartMs),
    healthScore: context?.account?.healthScore,
    routingPolicy: rotator?.getConfig?.()?.routingPolicy || "timer-first",
    retries: context?.retries,
    compression: getCompressionHeaderOpts(compressionStats),
  });

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...rotatorHeaders,
  });
  const stopKeepalive = startSseKeepalive(
    res,
    options.keepaliveIntervalMs ?? rotator?.getConfig?.()?.sseKeepaliveIntervalMs,
  );
  const emptyCompletion: CompatCompletion = {
    text: "",
    thinkingText: undefined,
    inputTokens: 0,
    outputTokens: 0,
    toolCalls: [],
  };
  writeResponsesEvent(res, {
    type: "response.created",
    response: buildResponsesResponse(
      request,
      responseId,
      createdAt,
      emptyCompletion,
      "in_progress",
      previousResponseId,
    ),
  });
  writeResponsesEvent(res, {
    type: "response.in_progress",
    response: buildResponsesResponse(
      request,
      responseId,
      createdAt,
      emptyCompletion,
      "in_progress",
      previousResponseId,
    ),
  });

  interface OpenCodeStreamingToolState {
    id: string;
    name: string;
    arguments: string;
    itemId: string;
    outputIndex: number;
  }
  const openCodeStreamingTools = new Map<number, OpenCodeStreamingToolState>();
  const closeReasoning = (): void => {
    if (reasoningOutputIndex === -1 || reasoningDone) return;
    reasoningDone = true;
    writeResponsesEvent(res, {
      type: "response.reasoning_summary_text.done",
      item_id: reasoningItemId,
      output_index: reasoningOutputIndex,
      summary_index: 0,
      text: thinkingText,
    });
    writeResponsesEvent(res, {
      type: "response.output_item.done",
      output_index: reasoningOutputIndex,
      item: {
        id: reasoningItemId,
        type: "reasoning",
        status: "completed",
        summary: [{ type: "summary_text", text: thinkingText }],
      },
    });
  };
  const ensureMessage = (): void => {
    if (messageOutputIndex !== -1) return;
    messageOutputIndex = nextOutputIndex++;
    messageItemId = makeCompatId("msg");
    writeResponsesEvent(res, {
      type: "response.output_item.added",
      output_index: messageOutputIndex,
      item: {
        id: messageItemId,
        type: "message",
        status: "in_progress",
        role: "assistant",
        content: [{ type: "output_text", text: "", annotations: [] }],
      },
    });
  };
  const emitOpenCodeZenLine = (line: string): void => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (!isRecord(parsed)) return;
      const usage = isRecord(parsed.usage) ? parsed.usage : null;
      if (usage) {
        if (typeof usage.prompt_tokens === "number") inputTokens = usage.prompt_tokens;
        if (typeof usage.completion_tokens === "number") outputTokens = usage.completion_tokens;
        if (typeof usage.input_tokens === "number") inputTokens = usage.input_tokens;
        if (typeof usage.output_tokens === "number") outputTokens = usage.output_tokens;
        if (
          isRecord(usage.input_tokens_details) &&
          typeof usage.input_tokens_details.cached_tokens === "number"
        ) {
          cachedTokens = usage.input_tokens_details.cached_tokens;
        } else if (
          isRecord(usage.prompt_tokens_details) &&
          typeof usage.prompt_tokens_details.cached_tokens === "number"
        ) {
          cachedTokens = usage.prompt_tokens_details.cached_tokens;
        } else if (typeof usage.cached_tokens === "number") {
          cachedTokens = usage.cached_tokens;
        }
      }
      if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) return;
      const choice = parsed.choices[0];
      if (!isRecord(choice)) return;
      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        upstreamFinishReason = choice.finish_reason;
      }
      const delta = isRecord(choice.delta) ? choice.delta : {};
      const reasoningDelta = typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : "";
      if (reasoningDelta) {
        if (reasoningOutputIndex === -1) {
          reasoningOutputIndex = nextOutputIndex++;
          reasoningItemId = makeCompatId("rs");
          writeResponsesEvent(res, {
            type: "response.output_item.added",
            output_index: reasoningOutputIndex,
            item: {
              id: reasoningItemId,
              type: "reasoning",
              status: "in_progress",
              summary: [],
            },
          });
        }
        thinkingText += reasoningDelta;
        writeResponsesEvent(res, {
          type: "response.reasoning_summary_text.delta",
          item_id: reasoningItemId,
          output_index: reasoningOutputIndex,
          summary_index: 0,
          delta: reasoningDelta,
        });
      }

      const contentDelta = typeof delta.content === "string" ? delta.content : "";
      if (contentDelta) {
        closeReasoning();
        ensureMessage();
        text += contentDelta;
        writeResponsesEvent(res, {
          type: "response.output_text.delta",
          item_id: messageItemId,
          output_index: messageOutputIndex,
          content_index: 0,
          delta: contentDelta,
        });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawToolCall of delta.tool_calls) {
          if (!isRecord(rawToolCall) || !isRecord(rawToolCall.function)) continue;
          const index = typeof rawToolCall.index === "number"
            ? rawToolCall.index
            : openCodeStreamingTools.size;
          const fn = rawToolCall.function;
          const name = typeof fn.name === "string" && fn.name ? fn.name : "unknown";
          const args = typeof fn.arguments === "string" ? fn.arguments : "";
          let state = openCodeStreamingTools.get(index);
          if (!state) {
            closeReasoning();
            const id = typeof rawToolCall.id === "string" && rawToolCall.id
              ? rawToolCall.id
              : `call_${Date.now().toString(36)}_${toolCallIndex++}`;
            state = {
              id,
              name,
              arguments: "",
              itemId: makeCompatId("fc"),
              outputIndex: nextOutputIndex++,
            };
            openCodeStreamingTools.set(index, state);
            toolCalls.push({
              id,
              type: "function",
              function: { name, arguments: "" },
            });
            writeResponsesEvent(res, {
              type: "response.output_item.added",
              output_index: state.outputIndex,
              item: {
                id: state.itemId,
                type: "function_call",
                status: "in_progress",
                call_id: state.id,
                name: state.name,
                arguments: "",
              },
            });
          } else if (name !== "unknown") {
            state.name = name;
            const call = toolCalls.find((candidate) => candidate.id === state?.id);
            if (call) call.function.name = name;
          }
          if (args) {
            state.arguments += args;
            const call = toolCalls.find((candidate) => candidate.id === state?.id);
            if (call) call.function.arguments = state.arguments;
            writeResponsesEvent(res, {
              type: "response.function_call_arguments.delta",
              item_id: state.itemId,
              output_index: state.outputIndex,
              delta: args,
            });
          }
        }
      }
    } catch {
      // Ignore malformed compatibility chunks; the normal stream finaliser
      // still returns a valid Responses envelope when possible.
    }
  };
  const closeOpenCodeTools = (): void => {
    for (const state of openCodeStreamingTools.values()) {
      writeResponsesEvent(res, {
        type: "response.function_call_arguments.done",
        item_id: state.itemId,
        output_index: state.outputIndex,
        arguments: state.arguments,
      });
      writeResponsesEvent(res, {
        type: "response.output_item.done",
        output_index: state.outputIndex,
        item: {
          id: state.itemId,
          type: "function_call",
          status: "completed",
          call_id: state.id,
          name: state.name,
          arguments: state.arguments,
        },
      });
    }
  };

  let tailBuffer = "";
  const emitOllamaLine = (line: string): void => {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.done === true) {
        if (typeof parsed.prompt_eval_count === "number")
          inputTokens = parsed.prompt_eval_count;
        if (typeof parsed.eval_count === "number")
          outputTokens = parsed.eval_count;
      }
      const message = isRecord(parsed.message) ? parsed.message : null;
      if (!message) return;
      const deltaText =
        typeof message.content === "string" ? message.content : "";
      const closeReasoningIfOpen = (): void => {
        if (reasoningOutputIndex !== -1 && !reasoningDone) {
          reasoningDone = true;
          writeResponsesEvent(res, {
            type: "response.reasoning_summary_text.done",
            item_id: reasoningItemId,
            output_index: reasoningOutputIndex,
            summary_index: 0,
            text: thinkingText,
          });
          writeResponsesEvent(res, {
            type: "response.output_item.done",
            output_index: reasoningOutputIndex,
            item: {
              id: reasoningItemId,
              type: "reasoning",
              status: "completed",
              summary: [{ type: "summary_text", text: thinkingText }],
            },
          });
        }
      };
      if (deltaText) {
        closeReasoningIfOpen();
        if (messageOutputIndex === -1) {
          messageOutputIndex = nextOutputIndex++;
          messageItemId = makeCompatId("msg");
          writeResponsesEvent(res, {
            type: "response.output_item.added",
            output_index: messageOutputIndex,
            item: {
              id: messageItemId,
              type: "message",
              status: "completed",
              role: "assistant",
              content: [
                { type: "output_text", text: "", annotations: [] },
              ],
            },
          });
        }
        text += deltaText;
        writeResponsesEvent(res, {
          type: "response.output_text.delta",
          item_id: messageItemId,
          output_index: messageOutputIndex,
          content_index: 0,
          delta: deltaText,
        });
      }
      if (Array.isArray(message.tool_calls)) {
        for (const tc of message.tool_calls) {
          if (!isRecord(tc) || !isRecord(tc.function)) continue;
          const name =
            typeof tc.function.name === "string" ? tc.function.name : "unknown";
          const args =
            typeof tc.function.arguments === "string"
              ? tc.function.arguments
              : JSON.stringify(tc.function.arguments ?? {});
          const callId = `call_${Date.now().toString(36)}_${toolCallIndex++}`;
          closeReasoningIfOpen();
          toolCalls.push({
            id: callId,
            type: "function",
            function: { name, arguments: args },
          });
          const item = {
            id: makeCompatId("fc"),
            type: "function_call",
            call_id: callId,
            name,
            arguments: args,
            status: "completed",
          };
          const outputIndex = nextOutputIndex++;
          writeResponsesEvent(res, {
            type: "response.output_item.added",
            output_index: outputIndex,
            item,
          });
          writeResponsesEvent(res, {
            type: "response.function_call_arguments.delta",
            item_id: item.id,
            output_index: outputIndex,
            delta: args,
          });
          writeResponsesEvent(res, {
            type: "response.function_call_arguments.done",
            item_id: item.id,
            output_index: outputIndex,
            arguments: args,
          });
          writeResponsesEvent(res, {
            type: "response.output_item.done",
            output_index: outputIndex,
            item,
          });
        }
      }
    } catch {
      // Ignore malformed NDJSON lines
    }
  };
  const decoder = new StringDecoder("utf8");
  const processResponsesLine = (line: string): void => {
    if (upstream === "ollama") {
      if (line) emitOllamaLine(line);
      return;
    }
    if (upstream === "opencode-zen") {
      emitOpenCodeZenLine(line);
      return;
    }
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          const response = isRecord(parsed.response) ? parsed.response : parsed;
          const candidates = Array.isArray(response.candidates)
            ? response.candidates
            : [];
          for (const candidate of candidates) {
            if (
              !isRecord(candidate) ||
              !isRecord(candidate.content) ||
              !Array.isArray(candidate.content.parts)
            )
              continue;
            for (const rawPart of candidate.content.parts) {
              const part = geminiResponsePartToCompat(rawPart);
              if (!part) continue;
              if (typeof part.text === "string" && part.text) {
                if (part.thought === true) {
                  // Stream reasoning content via Responses API reasoning events.
                  // First thought chunk: open the reasoning output item.
                  if (reasoningOutputIndex === -1) {
                    reasoningOutputIndex = nextOutputIndex++;
                    reasoningItemId = makeCompatId("rs");
                    writeResponsesEvent(res, {
                      type: "response.output_item.added",
                      output_index: reasoningOutputIndex,
                      item: {
                        id: reasoningItemId,
                        type: "reasoning",
                        status: "in_progress",
                        summary: [],
                      },
                    });
                  }
                  writeResponsesEvent(res, {
                    type: "response.reasoning_summary_text.delta",
                    item_id: reasoningItemId,
                    output_index: reasoningOutputIndex,
                    summary_index: 0,
                    delta: part.text,
                  });
                  thinkingText += part.text;
                  continue;
                }
                // Non-thought text arriving: close reasoning item immediately so Codex
                // sees a completed reasoning block before any content/tool items.
                if (reasoningOutputIndex !== -1 && !reasoningDone) {
                  reasoningDone = true;
                  writeResponsesEvent(res, {
                    type: "response.reasoning_summary_text.done",
                    item_id: reasoningItemId,
                    output_index: reasoningOutputIndex,
                    summary_index: 0,
                    text: thinkingText,
                  });
                  writeResponsesEvent(res, {
                    type: "response.output_item.done",
                    output_index: reasoningOutputIndex,
                    item: {
                      id: reasoningItemId,
                      type: "reasoning",
                      status: "completed",
                      summary: [{ type: "summary_text", text: thinkingText }],
                    },
                  });
                }
                if (messageOutputIndex === -1) {
                  messageOutputIndex = nextOutputIndex++;
                  messageItemId = makeCompatId("msg");
                  writeResponsesEvent(res, {
                    type: "response.output_item.added",
                    output_index: messageOutputIndex,
                    item: {
                      id: messageItemId,
                      type: "message",
                      status: "completed",
                      role: "assistant",
                      content: [
                        { type: "output_text", text: "", annotations: [] },
                      ],
                    },
                  });
                }
                text += part.text;
                writeResponsesEvent(res, {
                  type: "response.output_text.delta",
                  item_id: messageItemId,
                  output_index: messageOutputIndex,
                  content_index: 0,
                  delta: part.text,
                });
              } else if (isRecord(part.functionCall)) {
                // functionCall arriving: close reasoning item immediately if still open
                if (reasoningOutputIndex !== -1 && !reasoningDone) {
                  reasoningDone = true;
                  writeResponsesEvent(res, {
                    type: "response.reasoning_summary_text.done",
                    item_id: reasoningItemId,
                    output_index: reasoningOutputIndex,
                    summary_index: 0,
                    text: thinkingText,
                  });
                  writeResponsesEvent(res, {
                    type: "response.output_item.done",
                    output_index: reasoningOutputIndex,
                    item: {
                      id: reasoningItemId,
                      type: "reasoning",
                      status: "completed",
                      summary: [{ type: "summary_text", text: thinkingText }],
                    },
                  });
                }
                const fc = part.functionCall;
                const name = typeof fc.name === "string" ? fc.name : "unknown";
                const args =
                  fc.args !== undefined ? JSON.stringify(fc.args) : "{}";
                const callId = `call_${Date.now().toString(36)}_${toolCallIndex++}`;
                if (
                  typeof part.thoughtSignature === "string" &&
                  part.thoughtSignature
                ) {
                  cacheThoughtSignature(callId, part.thoughtSignature);
                }
                toolCalls.push({
                  id: callId,
                  type: "function",
                  function: { name, arguments: args },
                });
                const item = {
                  id: makeCompatId("fc"),
                  type: "function_call",
                  call_id: callId,
                  name,
                  arguments: args,
                  status: "completed",
                };
                const outputIndex = nextOutputIndex++;
                writeResponsesEvent(res, {
                  type: "response.output_item.added",
                  output_index: outputIndex,
                  item,
                });
                writeResponsesEvent(res, {
                  type: "response.function_call_arguments.delta",
                  item_id: item.id,
                  output_index: outputIndex,
                  delta: args,
                });
                writeResponsesEvent(res, {
                  type: "response.function_call_arguments.done",
                  item_id: item.id,
                  output_index: outputIndex,
                  arguments: args,
                });
                writeResponsesEvent(res, {
                  type: "response.output_item.done",
                  output_index: outputIndex,
                  item,
                });
              }
            }
          }
          const usage = isRecord(response.usageMetadata)
            ? response.usageMetadata
            : isRecord(response.usage)
              ? response.usage
              : null;
          if (usage) {
            if (typeof usage.promptTokenCount === "number")
              inputTokens = usage.promptTokenCount;
            if (typeof usage.candidatesTokenCount === "number")
              outputTokens = usage.candidatesTokenCount;
            if (typeof usage.cachedContentTokenCount === "number")
              cachedTokens = usage.cachedContentTokenCount;
            if (typeof usage.cached_tokens === "number")
              cachedTokens = usage.cached_tokens;
            if (typeof usage.input_tokens === "number")
              inputTokens = usage.input_tokens;
            if (typeof usage.output_tokens === "number")
              outputTokens = usage.output_tokens;
          }
        } catch {
          // Ignore malformed JSON chunks
        }
  };

  try {
    for await (const chunk of nodeStream) {
      if (reqClosed) {
        break;
      }
      idleGuard.reset();
      if (firstByteMs === undefined) firstByteMs = Date.now() - streamStartMs;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      tailBuffer += decoder.write(buf);
      let newlineIdx;
      while ((newlineIdx = tailBuffer.indexOf("\n")) >= 0) {
        const line = tailBuffer.slice(0, newlineIdx).trim();
        tailBuffer = tailBuffer.slice(newlineIdx + 1);
        processResponsesLine(line);
      }
      await waitForResponseDrain(res, options.backpressureTimeoutMs);
    }
    if (!reqClosed) {
      tailBuffer += decoder.end();
      if (tailBuffer.length > 0) {
        for (const rawLine of tailBuffer.split("\n")) {
          const line = rawLine.trim();
          if (line) processResponsesLine(line);
        }
        tailBuffer = "";
      }
    }
  } catch (err) {
    if (!reqClosed) {
      streamError ??= redactSensitive(String(err)).slice(0, 200);
      compatLogger.warn(
        `Responses stream read error: ${streamError}`,
      );
      if (!nodeStream.destroyed) nodeStream.destroy();
    }
  } finally {
    idleGuard.clear();
    stopKeepalive();
    req.off("aborted", closeUpstreamForClient);
    responseEvents.off?.("close", onResClose);
  }

  const completion: CompatCompletion = {
    text,
    thinkingText: thinkingText || undefined,
    inputTokens,
    outputTokens,
    cachedTokens,
    firstByteMs,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    streamError,
    finishReason: upstreamFinishReason,
    ...(reqClosed ? { aborted: true } : {}),
    rawResponse: {
      id: responseId,
      object: "response",
      created: createdAt,
      output_text: text,
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        ...(cachedTokens !== undefined
          ? { prompt_tokens_details: { cached_tokens: cachedTokens } }
          : {}),
      },
    },
  };
  if (!reqClosed && !res.writableEnded && streamError) {
    writeResponsesEvent(res, {
      type: "error",
      error: { code: "stream_error", message: streamError },
    });
    res.end();
  } else if (!reqClosed && !res.writableEnded) {
    // Close reasoning item if it was never closed mid-stream
    if (reasoningOutputIndex !== -1 && !reasoningDone) {
      writeResponsesEvent(res, {
        type: "response.reasoning_summary_text.done",
        item_id: reasoningItemId,
        output_index: reasoningOutputIndex,
        summary_index: 0,
        text: thinkingText,
      });
      writeResponsesEvent(res, {
        type: "response.output_item.done",
        output_index: reasoningOutputIndex,
        item: {
          id: reasoningItemId,
          type: "reasoning",
          status: "completed",
          summary: [{ type: "summary_text", text: thinkingText }],
        },
      });
    }
    if (upstream === "opencode-zen") closeOpenCodeTools();
    if (messageOutputIndex !== -1) {
      writeResponsesEvent(res, {
        type: "response.output_text.done",
        item_id: messageItemId,
        output_index: messageOutputIndex,
        content_index: 0,
        text,
      });
      writeResponsesEvent(res, {
        type: "response.output_item.done",
        output_index: messageOutputIndex,
        item: {
          id: messageItemId,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      });
    }
    writeResponsesEvent(res, {
      type: "response.completed",
      response: buildResponsesResponse(
        request,
        responseId,
        createdAt,
        completion,
        "completed",
        previousResponseId,
      ),
    });
    res.end();
  }
  return completion;
}

async function completeResponsesViaRotator(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
  request: OpenAIResponsesRequest,
  body: RequestBody,
  responseId: string,
  previousResponseId: string | null,
  options?: {
    callType?: string;
    apiKeyHash?: string | null;
    requesterIp?: string | null;
    rawRequest?: unknown;
    rawResponse?: unknown;
    compressionStats?: CompressionStats | null;
    /** Original turns and tools, before translation; identifies the conversation for the rotation guard. */
    conversation?: { model: string; messages: unknown; tools: unknown; sessionId?: string | null };
  },
): Promise<{
  completion: CompatCompletion;
  status: number;
  errorText?: string;
  streamed: boolean;
  context?: RotationAttemptContext;
  compressionStats?: CompressionStats | null;
}> {
  const startedAt = Date.now();
  const createdAt = Math.floor(Date.now() / 1000);
  const { controller, cleanup } = attachClientAbortController(req, res);
  const outcome = await withRotation(
    rotator,
    body.model,
    flattenHeaders(req.headers),
    body,
    async (response, context) => {
      const completion = await streamResponsesSse(
        response.body,
        req,
        res,
        request,
        responseId,
        previousResponseId,
        createdAt,
        context,
        rotator,
        options?.compressionStats,
        upstreamFormat(context),
      );
      if (completion.inputTokens > 0 || completion.outputTokens > 0) {
        rotator.recordTokenUsage(
          context.displayModelKey,
          completion.inputTokens,
          completion.outputTokens,
        );
      }
      recordCompatOutcome(
        rotator,
        body,
        context,
        completion.aborted ? 499 : completion.streamError ? 502 : response.status,
        completion,
        undefined,
        options,
      );
      return completion;
    },
    controller.signal,
    {
      conversationFingerprint: options?.conversation
        ? conversationFingerprint(
            options.conversation.model,
            options.conversation.messages,
            options.conversation.tools,
            options.conversation.sessionId ??
              extractConversationSessionId(
                req.headers,
                options.rawRequest,
                options.apiKeyHash,
              ),
          )
        : null,
    },
  ).finally(cleanup);
  if (!outcome.ok) {
    recordCompatFailure(rotator, body, outcome, startedAt, options);
    return {
      completion: { text: "", inputTokens: 0, outputTokens: 0 },
      status: outcome.status,
      errorText: outcome.retryAfterMs
        ? `${outcome.errorText}; retryAfterMs=${outcome.retryAfterMs}`
        : outcome.errorText,
      streamed: false,
      context: outcome.context,
    };
  }
  return {
    completion: outcome.result,
    status: outcome.result.aborted ? 499 : outcome.result.streamError ? 502 : 200,
    streamed: true,
    context: outcome.context,
    compressionStats: options?.compressionStats,
  };
}

function logCompatFailure(
  providerName: "OpenAI" | "Anthropic",
  status: number,
  model: string,
): void {
  const summary =
    status === 499
      ? `${providerName} compat request aborted before completion status=499`
      : `${providerName} compat upstream failed status=${status}`;
  compatLogger.warn(`${summary} model=${model}`);
}

class NonOkOutcomeError extends Error {
  constructor(public outcome: RotationOutcome<CompatCompletion>) {
    super("Non-ok rotation outcome");
  }
}

async function completeViaRotator(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
  body: RequestBody,
  streamMode: "none" | "openai" | "anthropic",
  options?: {
    callType?: string;
    apiKeyHash?: string | null;
    requesterIp?: string | null;
    rawRequest?: unknown;
    rawResponse?: unknown;
    compressionStats?: CompressionStats | null;
    autoRecoveryEnabled?: boolean;
    /** Original turns and tools, before translation; identifies the conversation for the rotation guard. */
    conversation?: { model: string; messages: unknown; tools: unknown; sessionId?: string | null };
  },
): Promise<{
  completion: CompatCompletion;
  status: number;
  errorText?: string;
  streamed: boolean;
  context?: RotationAttemptContext;
  retrySameAccountOnly?: boolean;
  isDeduplicated?: boolean;
  compressionStats?: CompressionStats | null;
}> {
  const startedAt = Date.now();
  const cfg = typeof rotator?.getConfig === "function" ? rotator.getConfig() : undefined;
  const enabled = cfg?.idempotencyEnabled === true;
  const windowMs = cfg?.idempotencyWindowMs ?? 2000;
  const shouldDedup = enabled && streamMode === "none" && !idempotencyManager.isOptedOut(req);
  const { controller, cleanup } = attachClientAbortController(req, res);

  let agySession: AgyStreamSession | undefined;
  const runWithRotation = () =>
    withRotation(
      rotator,
      body.model,
      flattenHeaders(req.headers),
      body,
      async (response, context) => {
        if (streamMode === "none") {
          const raw = await response.text();
          const format = upstreamFormat(context);
          const completion = format === "opencode-zen"
            ? parseOpenAiJson(raw)
            : format === "ollama"
              ? parseOllamaNdjson(raw)
              : parseAntigravitySse(raw);
          if (format === "ollama" && completion.streamError) {
            if (body.displayModel?.toLowerCase() !== "auto") throw new Error(completion.streamError);
            markEmptyAutoOutput("ollama", body.model);
            recordCompatOutcome(rotator, body, context, 502, completion, undefined, options);
            return completion;
          }
          if (completion.inputTokens > 0 || completion.outputTokens > 0) {
            rotator.recordTokenUsage(
              context.displayModelKey,
              completion.inputTokens,
              completion.outputTokens,
            );
          }
          recordCompatOutcome(
            rotator,
            body,
            context,
            completion.aborted ? 499 : completion.streamError ? 502 : response.status,
            completion,
            undefined,
            options,
          );
          return completion;
        } else {
          let upstreamBody: ReadableStream<Uint8Array> | null = response.body;
          if (body.displayModel?.toLowerCase() === "auto" && upstreamFormat(context) === "ollama" && upstreamBody) {
            let gated;
            try { gated = await gateOllamaOutput(upstreamBody); }
            catch { if (controller.signal.aborted) throw controller.signal.reason; gated = { useful: false, body: new Response("").body! }; }
            upstreamBody = gated.body;
            if (!gated.useful) {
              markEmptyAutoOutput("ollama", body.model);
              const completion = { ...parseOllamaNdjson(await new Response(upstreamBody).text()), streamError: "Auto Ollama produced no useful output before commitment" };
              if (completion.inputTokens > 0 || completion.outputTokens > 0) rotator.recordTokenUsage(context.displayModelKey, completion.inputTokens, completion.outputTokens);
              recordCompatOutcome(rotator, body, context, 502, completion, undefined, options);
              return completion;
            }
          }
          if (context.providerId === ANTIGRAVITY_AGY_PROVIDER_ID) {
            agySession ??= {
              id: `${streamMode === "openai" ? "chatcmpl-" : "msg_"}${Date.now().toString(36)}`,
              created: Math.floor(Date.now() / 1000),
            };
          }
          const completion = await streamCompatSse(
            upstreamBody,
            req,
            res,
            body.displayModel?.toLowerCase() === "auto"
              ? body.model
              : body.displayModel || body.model,
            streamMode,
            context,
            rotator,
            options?.compressionStats,
            upstreamFormat(context),
            { agySession },
          );
          if (completion.inputTokens > 0 || completion.outputTokens > 0) {
            rotator.recordTokenUsage(
              context.displayModelKey,
              completion.inputTokens,
              completion.outputTokens,
            );
          }
          recordCompatOutcome(
            rotator,
            body,
            context,
            completion.aborted ? 499 : completion.streamError ? 502 : response.status,
            completion,
            undefined,
            options,
          );
          return completion;
        }
      },
      controller.signal,
      {
        autoRecovery: options?.autoRecoveryEnabled === true && body.displayModel?.toLowerCase() === "auto",
        conversationFingerprint: options?.conversation
          ? conversationFingerprint(
            options.conversation.model,
            options.conversation.messages,
            options.conversation.tools,
            options.conversation.sessionId ??
              extractConversationSessionId(
                req.headers,
                options.rawRequest,
                options.apiKeyHash,
              ),
          )
          : null,
      },
    );

  let outcome: RotationOutcome<CompatCompletion>;
  let isDeduplicated = false;

  try {
    if (shouldDedup) {
      const clientKey = idempotencyManager.extractClientKey(req);
      const key = idempotencyManager.computeKey(
        body.model,
        options?.rawRequest || body,
        clientKey,
      );
      const dedupRes = await idempotencyManager
        .execute(key, windowMs, async () => {
          const res = await runWithRotation();
          if (!res.ok) {
            throw new NonOkOutcomeError(res);
          }
          return res;
        })
        .catch((err) => {
          if (err instanceof NonOkOutcomeError) {
            return { result: err.outcome, isDeduplicated: false };
          }
          throw err;
        });
      outcome = dedupRes.result;
      isDeduplicated = dedupRes.isDeduplicated;
    } else {
      outcome = await runWithRotation();
    }
  } finally {
    agySession?.stopKeepalive?.();
    cleanup();
  }

  if (!outcome.ok) {
    recordCompatFailure(rotator, body, outcome, startedAt, options);
    if (agySession && streamMode !== "none" && res.headersSent && !res.writableEnded && !res.destroyed) {
      if (!controller.signal.aborted) writeCompatStreamError(res, streamMode, redactSensitive(outcome.errorText).slice(0, 200));
      res.end();
    }
    if (outcome.status === 404) {
      compatLogger.warn(
        `Compat upstream 404 endpoint=${outcome.endpoint || "unknown"} ${summarizeCompatRequest(body)} error=${(outcome.errorText || "").slice(0, 300)}`,
      );
    }
    return {
      completion: { text: "", inputTokens: 0, outputTokens: 0 },
      status: outcome.status,
      retrySameAccountOnly: outcome.retrySameAccountOnly,
      errorText: outcome.retryAfterMs
        ? `${outcome.errorText}; retryAfterMs=${outcome.retryAfterMs}`
        : outcome.errorText,
      streamed: streamMode !== "none" && res.headersSent,
      context: outcome.context,
      isDeduplicated,
      compressionStats: options?.compressionStats,
    };
  }
  if (outcome.result.aborted && !res.headersSent) return { completion: outcome.result, status: 499, errorText: "Request aborted by client", streamed: false, context: outcome.context };
  if (outcome.result.streamError && !res.headersSent) return { completion: outcome.result, status: 502, errorText: outcome.result.streamError, streamed: false, context: outcome.context };
  return {
    completion: outcome.result,
    status: outcome.result.aborted ? 499 : outcome.result.streamError ? 502 : 200,
    streamed: streamMode !== "none",
    context: outcome.context,
    isDeduplicated,
    compressionStats: options?.compressionStats,
  };
}

export { getEffectiveAntigravityModels };
export type { CompatModelEntry };

export interface OpenAIModelCatalogEntry {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
  context_window: number;
  max_model_len: number;
  meta: Record<string, unknown>;
}

const SCALAR_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const TIERED_REASONING_EFFORTS = ["low", "medium", "high"] as const;

function withAdaptiveTieredEfforts(model: CompatModelEntry): CompatModelEntry {
  if (
    model.isThinking &&
    model.thinkingBudget === -1 &&
    getModelFamily(model.id) !== "claude" &&
    isTieredEffortModel(model.id)
  ) {
    return {
      ...model,
      reasoningEfforts: [...TIERED_REASONING_EFFORTS],
    };
  }
  return model;
}

function getOpenAIAntigravityModels(
  source: ModelCatalogSource,
): CompatModelEntry[] {
  // Effort aliases stand in for their targets, so filter before swapping them.
  const all = getEffectiveAntigravityModels();
  const result = all
    .filter((model) => isModelServed(source, "google-antigravity", model.id))
    .map(withAdaptiveTieredEfforts);
  const rules = getEffortRouting();
  if (!rules || Object.keys(rules).length === 0) {
    return result;
  }

  const servedById = new Map(result.map((model) => [model.id.toLowerCase(), model]));
  const successfulAliases: Array<{
    alias: string;
    representative: CompatModelEntry;
    isThinking: boolean;
    reasoningEfforts?: string[];
    defaultReasoningEffort?: string;
  }> = [];
  const hiddenTargetIds = new Set<string>();
  const successfulAliasNames = new Set<string>();
  const unavailableAliasNames = new Set<string>();

  for (const [alias, rule] of Object.entries(rules)) {
    const defaultEffortKey = rule.defaultEffort;
    const defaultTargetId = rule.targets[defaultEffortKey];
    if (!defaultTargetId) {
      compatLogger.warn(
        `Effort routing alias "${alias}" default effort "${defaultEffortKey}" target not found; skipping catalog swap`,
      );
      continue;
    }
    const route = resolveModelRoute(source, alias);
    // A live provider's exact id wins over an effort alias. Leave its catalog
    // entry and the unused Antigravity targets to the normal route deduplication.
    if (route.kind === "provider" && route.providerId !== "google-antigravity") continue;
    // Review applies to listed ids; an operator's unlisted alias may still
    // use a reviewed target. Check it like a request, including upstream aliases.
    if (route.kind === "off" || isRequestOff(source, {
      catalogModel: alias,
      model: defaultTargetId,
      providerId: "google-antigravity",
    })) {
      unavailableAliasNames.add(alias.toLowerCase());
      continue;
    }
    const representative = servedById.get(defaultTargetId.toLowerCase());
    if (!representative) {
      // A default target turned off on the Models page hides the alias; only
      // a target missing from the catalog is a configuration problem.
      if (!all.some((m) => m.id.toLowerCase() === defaultTargetId.toLowerCase())) {
        compatLogger.warn(
          `Effort routing alias "${alias}" default target "${defaultTargetId}" absent from catalog; skipping catalog swap`,
        );
      }
      continue;
    }

    const servedTargetModels: CompatModelEntry[] = [];
    const servedEffortSet = new Set<string>();
    for (const [effortKey, targetId] of Object.entries(rule.targets)) {
      const target = servedById.get(targetId.toLowerCase());
      if (!target) continue;
      if (
        isRequestOff(source, {
          catalogModel: alias,
          model: targetId,
          providerId: "google-antigravity",
        })
      ) {
        continue;
      }
      servedTargetModels.push(target);
      servedEffortSet.add(effortKey.trim().toLowerCase());
    }
    const aliasEfforts = SCALAR_REASONING_EFFORTS.filter((effort) =>
      servedEffortSet.has(effort),
    );
    const aliasIsThinking =
      representative.isThinking || servedTargetModels.some((model) => model.isThinking);
    const hasAliasEffortSelector = aliasEfforts.length >= 2;
    const normalizedDefaultEffort = defaultEffortKey.trim().toLowerCase();

    successfulAliases.push({
      alias,
      representative,
      isThinking: aliasIsThinking,
      reasoningEfforts: hasAliasEffortSelector
        ? aliasEfforts
        : representative.reasoningEfforts,
      defaultReasoningEffort: hasAliasEffortSelector
        ? aliasEfforts.includes(
            normalizedDefaultEffort as (typeof SCALAR_REASONING_EFFORTS)[number],
          )
          ? normalizedDefaultEffort
          : undefined
        : representative.defaultReasoningEffort,
    });
    successfulAliasNames.add(alias.toLowerCase());
    for (const targetId of Object.values(rule.targets)) {
      hiddenTargetIds.add(targetId.toLowerCase());
    }
  }

  const filtered = result.filter(
    (m) =>
      !unavailableAliasNames.has(m.id.toLowerCase()) &&
      !hiddenTargetIds.has(m.id.toLowerCase()) &&
      !successfulAliasNames.has(m.id.toLowerCase()),
  );

  for (const {
    alias,
    representative,
    isThinking,
    reasoningEfforts,
    defaultReasoningEffort,
  } of successfulAliases) {
    filtered.push({
      ...representative,
      id: alias,
      isThinking,
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    });
  }

  return filtered;
}

/**
 * Build the OpenAI-compatible `/v1/models` catalog for the proxy.
 *
 * Dynamically discovered Antigravity models are included unless Antigravity is
 * turned off. An active rotator also contributes its other providers. Models
 * turned off on the dashboard's Models page are left out, and an id more than
 * one provider lists appears once, owned by the provider its requests go to.
 */
export function buildOpenAIModelCatalog(
  rotator?: AccountRotator,
): OpenAIModelCatalogEntry[] {
  const source: ModelCatalogSource = rotator ?? {};
  const served = (providerId: string) => (id: string) => isModelServed(source, providerId, id);
  const antigravityModels = isProviderTurnedOff(rotator?.getConfig?.(), "google-antigravity")
    ? []
    : getOpenAIAntigravityModels(source);
  const catalog: OpenAIModelCatalogEntry[] = antigravityModels.map(
    ({
      id,
      ctx,
      family,
      quotaPool,
      multimodal,
      tools,
      maxOutputTokens,
      thinkingBudget,
      minThinkingBudget,
      isThinking,
      reasoningEfforts,
      defaultReasoningEffort,
    }) => ({
      id,
      object: "model",
      created: 0,
      owned_by: "tuxevil-rotator",
      context_window: ctx,
      max_model_len: ctx,
      meta: {
        context_length: ctx,
        family,
        quota_pool: quotaPool,
        multimodal,
        tool_calling: tools,
        max_output_tokens: maxOutputTokens,
        thinking: isThinking,
        thinking_budget: thinkingBudget,
        ...(minThinkingBudget !== undefined
          ? { min_thinking_budget: minThinkingBudget }
          : {}),
        ...(isThinking && reasoningEfforts && reasoningEfforts.length > 0
          ? { reasoning_efforts: reasoningEfforts }
          : {}),
        ...(isThinking &&
        reasoningEfforts &&
        reasoningEfforts.length > 0 &&
        defaultReasoningEffort &&
        reasoningEfforts.includes(defaultReasoningEffort)
          ? { default_reasoning_effort: defaultReasoningEffort }
          : {}),
      },
    }),
  );
  const hasActiveProvider = (providerId: string): boolean =>
    rotator?.hasActiveProvider(providerId) ?? false;
  const ollamaModels = hasActiveProvider("ollama")
    ? (rotator?.getOllamaModels?.() ?? []).filter(served("ollama"))
    : [];
  if (hasActiveProvider("openai-codex")) {
    for (const model of getCodexModels()) {
      if (!served("openai-codex")(model.id)) continue;
      catalog.push({
        id: model.id,
        object: "model",
        created: 0,
        owned_by: "openai-codex",
        context_window: model.contextWindow,
        max_model_len: model.contextWindow,
        meta: {
          context_length: model.contextWindow,
          family: "openai-codex",
          provider: "openai-codex",
          reasoning: model.reasoning,
          ...(model.reasoning && model.reasoningEfforts ? { reasoning_efforts: model.reasoningEfforts } : {}),
          ...(model.reasoning && model.defaultReasoningEffort ? { default_reasoning_effort: model.defaultReasoningEffort } : {}),
          multimodal: model.multimodal,
          tool_calling: model.tools,
        },
      });
    }
  }
  for (const id of ollamaModels) {
    catalog.push({
      id,
      object: "model",
      created: 0,
      owned_by: "ollama",
      context_window: 128000,
      max_model_len: 128000,
      meta: {
        context_length: 128000,
        family: "ollama-cloud",
        quota_pool: "ollama-cloud",
        multimodal: false,
        tool_calling: true,
      },
    });
  }
  if (hasActiveProvider("antigravity-agy")) {
    for (const modelId of rotator?.getAgyModels?.() ?? []) {
      if (!served("antigravity-agy")(modelId)) continue;
      const entry = agyModelCatalog.getModel(modelId);
      const ctx = entry?.contextWindow ?? 1_048_576;
      catalog.push({
        id: modelId,
        object: "model",
        created: 0,
        owned_by: "antigravity-agy",
        context_window: ctx,
        max_model_len: ctx,
        meta: {
          context_length: ctx,
          family: "antigravity-agy",
          provider: "antigravity-agy",
          quota_pool: entry?.quotaPool,
          multimodal: entry?.supportsImages ?? true,
          tool_calling: true,
          reasoning: true,
        },
      });
    }
  }
  if (hasActiveProvider(OPENCODE_ZEN_PROVIDER_ID)) {
    for (const spec of servableOpenCodeZenModels(rotator)) {
      if (!served(OPENCODE_ZEN_PROVIDER_ID)(spec.id)) continue;
      catalog.push({
        id: spec.id,
        object: "model",
        created: 0,
        owned_by: OPENCODE_ZEN_PROVIDER_ID,
        context_window: spec.contextWindow,
        max_model_len: spec.contextWindow,
        meta: {
          context_length: spec.contextWindow,
          family: "opencode-zen",
          provider: OPENCODE_ZEN_PROVIDER_ID,
          multimodal: spec.multimodal,
          tool_calling: spec.tools,
          reasoning: spec.reasoning,
        },
      });
    }
  }
  const discovered = dedupeByRoute(catalog, source);
  if (rotator?.getConfig?.().typesafeRouting?.enabled && discovered.length > 0) {
    const context = Math.min(...discovered.map(entry => entry.context_window));
    discovered.unshift({ id: "auto", object: "model", created: 0, owned_by: "tuxevil-rotator",
      context_window: context, max_model_len: context,
      meta: { context_length: context, family: "automatic-routing", multimodal: discovered.some(entry => entry.meta.multimodal), tool_calling: discovered.some(entry => entry.meta.tool_calling) } });
  }
  return discovered;
}

/** Keep one entry per id: the one owned by the provider its requests go to. */
function dedupeByRoute(
  catalog: OpenAIModelCatalogEntry[],
  source: ModelCatalogSource,
): OpenAIModelCatalogEntry[] {
  const counts = new Map<string, number>();
  for (const entry of catalog) {
    const id = entry.id.toLowerCase();
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  if ([...counts.values()].every((count) => count === 1)) return catalog;
  const ownerOf = (providerId: string) =>
    providerId === "google-antigravity" ? "tuxevil-rotator" : providerId;
  const kept = new Set<string>();
  return catalog.filter((entry) => {
    const id = entry.id.toLowerCase();
    if (counts.get(id) === 1) return true;
    if (kept.has(id)) return false;
    const route = resolveModelRoute(source, entry.id);
    if (route.kind === "provider" && ownerOf(route.providerId) !== entry.owned_by) return false;
    kept.add(id);
    return true;
  });
}

export function serveOpenAIModels(
  res: ServerResponse,
  rotator?: AccountRotator,
): void {
  writeJson(res, 200, { object: "list", data: buildOpenAIModelCatalog(rotator) });
}

export function serveGeminiModels(res: ServerResponse, rotator?: AccountRotator): void {
  const source: ModelCatalogSource = rotator ?? {};
  const models = isProviderTurnedOff(rotator?.getConfig?.(), "google-antigravity")
    ? []
    : getEffectiveAntigravityModels().filter((model) =>
        isModelServed(source, "google-antigravity", model.id),
      );
  writeJson(res, 200, {
    models: models.map(
      ({
        id,
        ctx,
        family,
        quotaPool,
        multimodal,
        tools,
        maxOutputTokens,
        thinkingBudget,
        minThinkingBudget,
        isThinking,
      }) => ({
        name: `models/${id}`,
        baseModelId: family,
        version: "v2.0",
        displayName: id,
        description: `Tuxevil Rotator Gemini-compatible model entry for ${id}`,
        inputTokenLimit: ctx,
        outputTokenLimit: maxOutputTokens,
        supportedGenerationMethods: [
          "generateContent",
          "streamGenerateContent",
        ],
        capabilities: {
          tools,
          multimodal,
          quotaPool,
          thinking: isThinking,
          thinkingBudget,
          ...(minThinkingBudget !== undefined
            ? { minThinkingBudget }
            : {}),
        },
      }),
    ),
  });
}

export async function handleGeminiGenerateContent(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = await readJsonBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError)
      return writeJson(res, 413, {
        error: { message: "Payload too large", status: "INVALID_ARGUMENT" },
      });
    return writeJson(res, 400, {
      error: { message: "Invalid JSON body", status: "INVALID_ARGUMENT" },
    });
  }
  if (!isRecord(parsed))
    return writeJson(res, 400, {
      error: { message: "Body must be an object", status: "INVALID_ARGUMENT" },
    });

  const pathname = new URL(req.url || "/", "http://localhost").pathname;
  const modelToken = pathname.match(
    /\/v1beta\/models\/(.+):(generateContent|streamGenerateContent)$/,
  )?.[1];
  const model = modelToken
    ? decodeURIComponent(modelToken).replace(/^models\//, "")
    : null;
  if (!model)
    return writeJson(res, 400, {
      error: { message: "Model path is required", status: "INVALID_ARGUMENT" },
    });

  const autoRequested = isAutoModel(model);
  const auth = await authenticateVirtualKey(req, autoRequested ? undefined : model);
  if (!auth.authenticated) {
    sendAuthErrorResponse(res, auth);
    return;
  }
  const apiKeyHash = auth.key?.tokenHash || (auth.rawKey ? hashKey(auth.rawKey) : null);

  const autoSelection = autoRequested
    ? await resolveAutoModel(rotator, "gemini", parsed, auth)
    : null;
  if (autoRequested && !autoSelection) {
    return writeJson(res, 503, {
      error: { message: "No compatible model is currently available", status: "UNAVAILABLE" },
    });
  }
  if (autoSelection && !authorizeResolvedAutoModel(res, auth, autoSelection.model)) return;
  const selectedModel = autoSelection?.model ?? model;
  if (isRequestOff(rotator, { model: selectedModel, providerId: autoSelection?.providerId })) {
    return writeJson(res, 404, {
      error: { code: 404, message: modelOffMessage(model), status: "NOT_FOUND" },
    });
  }

  const body: RequestBody = {
    model: selectedModel,
    project: "",
    ...(autoRequested
      ? {
          displayModel: model,
          providerId: autoSelection?.providerId,
          selectionMode: autoSelection?.mode,
          selectionConfidence: autoSelection?.confidence,
          selectionReason: autoSelection?.reason,
        }
      : {}),
    request: {
      contents: Array.isArray(parsed.contents) ? parsed.contents : [],
      systemInstruction: parsed.systemInstruction,
      generationConfig: parsed.generationConfig,
      tools: parsed.tools,
    },
  };
  const started = Date.now();
  const result = await completeViaRotator(req, res, rotator, body, "none", {
    callType: "gemini",
    apiKeyHash,
    requesterIp: req.socket?.remoteAddress || null,
    rawRequest: parsed,
  });
  if (result.status !== 200) {
    const compact = compactSessionResponse(result.status, result.errorText);
    if (compact) return writeJson(res, compact.status, compact.body, compact.headers);
    const retrySec = extractRetryAfterSeconds(result.errorText);
    const headers: Record<string, string> = retrySec ? { "Retry-After": String(retrySec) } : {};
    const message = retrySec
      ? rateLimitMessage(retrySec, result.retrySameAccountOnly)
      : (result.errorText || "Upstream error");
    return writeJson(res, result.status, {
      error: {
        message,
        status: result.status === 429 ? "RESOURCE_EXHAUSTED" : "UPSTREAM_ERROR",
        ...(retrySec ? { retry_after_seconds: retrySec } : {}),
      },
    }, headers);
  }
  if (result.streamed) return;
  const totalMs = Date.now() - started;
  const ttfbMs = result.completion.firstByteMs ?? totalMs;
  const rotatorHeaders = buildRotatorResponseHeaders({
    accountLabel: result.context?.label,
    model: autoRequested ? result.context?.selectedModel ?? selectedModel : model,
    requestedModel: result.context?.requestedModel,
    selectedProvider: result.context?.providerId,
    modelSelection: result.context?.selectionMode,
    selectionConfidence: result.context?.selectionConfidence,
    selectionReason: result.context?.selectionReason,
    latencyMs: totalMs,
    ttfbMs,
    inputTokens: result.completion.inputTokens,
    outputTokens: result.completion.outputTokens,
    healthScore: result.context?.account?.healthScore,
    routingPolicy: rotator?.getConfig?.()?.routingPolicy || "timer-first",
    idempotencyHit: result.isDeduplicated,
    retries: result.context?.retries,
    compression: getCompressionHeaderOpts(result.compressionStats),
  });
  writeJson(res, 200, {
    candidates: [
      {
        content: {
          role: "model",
          parts: result.completion.geminiParts ?? [{ text: result.completion.text }],
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: result.completion.inputTokens,
      candidatesTokenCount: result.completion.outputTokens,
      totalTokenCount:
        result.completion.inputTokens + result.completion.outputTokens,
      ...(result.completion.cachedTokens !== undefined
        ? { cachedContentTokenCount: result.completion.cachedTokens }
        : {}),
    },
  }, rotatorHeaders);
}

export const DEFAULT_IMAGE_GENERATION_MODEL = "gemini-nano-banana-3";

// OpenAI `size` values and the Gemini `imageConfig.aspectRatio` they map to.
// Only non-square ratios are forwarded; the upstream decides the concrete
// pixel size. `auto` and square sizes send no imageConfig.
const IMAGE_SIZE_ASPECT_RATIOS: Record<string, string> = {
  "256x256": "1:1",
  "512x512": "1:1",
  "1024x1024": "1:1",
  "1536x1024": "3:2",
  "1024x1536": "2:3",
  "1792x1024": "16:9",
  "1024x1792": "9:16",
};

function imageAspectRatioForSize(size: string): string | null {
  const ratio = IMAGE_SIZE_ASPECT_RATIOS[size];
  return ratio && ratio !== "1:1" ? ratio : null;
}

function writeOpenAIImageError(
  res: ServerResponse,
  status: number,
  message: string,
  options?: {
    type?: string;
    param?: string | null;
    code?: string | null;
    headers?: Record<string, string>;
  },
): void {
  writeJson(
    res,
    status,
    {
      error: {
        message,
        type: options?.type ?? "invalid_request_error",
        param: options?.param ?? null,
        code: options?.code ?? null,
      },
    },
    options?.headers,
  );
}

/**
 * OpenAI-compatible `POST /v1/images/generations`. Builds a native Gemini
 * `generateContent` request (`responseModalities: ["IMAGE"]`) per image and
 * returns the upstream `inlineData` parts as `b64_json`. Only b64_json is
 * supported (the rotator does not host generated files), and the model must
 * be an image-generation model; it defaults to `gemini-nano-banana-3`.
 */
export async function handleOpenAIImagesGenerations(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = await readJsonBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return writeOpenAIImageError(res, 413, "Payload too large");
    }
    return writeOpenAIImageError(res, 400, "Invalid JSON body");
  }
  if (!isRecord(parsed)) {
    return writeOpenAIImageError(res, 400, "Body must be an object");
  }

  const prompt = typeof parsed.prompt === "string" ? parsed.prompt.trim() : "";
  if (!prompt) {
    return writeOpenAIImageError(
      res,
      400,
      "Missing required parameter: 'prompt' must be a non-empty string.",
      { param: "prompt" },
    );
  }

  const rawModel = parsed.model;
  if (rawModel !== undefined && (typeof rawModel !== "string" || !rawModel.trim())) {
    return writeOpenAIImageError(res, 400, "Parameter 'model' must be a string.", {
      param: "model",
    });
  }
  const model = typeof rawModel === "string" && rawModel.trim()
    ? rawModel.trim()
    : DEFAULT_IMAGE_GENERATION_MODEL;
  if (model.toLowerCase() === "auto") {
    return writeOpenAIImageError(
      res,
      400,
      "Model 'auto' is not supported for image generation; pass an explicit image model (e.g. 'gemini-nano-banana-3').",
      { param: "model", code: "model_not_found" },
    );
  }
  if (!isImageGenerationModel(model)) {
    return writeOpenAIImageError(
      res,
      400,
      `Model '${model}' is not an image generation model. Use an image model such as 'gemini-nano-banana-3', 'gemini-3.1-flash-image' or 'imagen-3'.`,
      { param: "model", code: "model_not_found" },
    );
  }

  const rawN = parsed.n;
  if (rawN !== undefined && (!Number.isInteger(rawN) || (rawN as number) < 1 || (rawN as number) > 10)) {
    return writeOpenAIImageError(
      res,
      400,
      "Parameter 'n' must be an integer between 1 and 10.",
      { param: "n" },
    );
  }
  const n = typeof rawN === "number" ? rawN : 1;

  const responseFormat = parsed.response_format;
  if (responseFormat !== undefined && responseFormat !== "b64_json") {
    return writeOpenAIImageError(
      res,
      400,
      responseFormat === "url"
        ? "Parameter 'response_format: \"url\"' is not supported; the rotator returns image bytes, so use 'b64_json'."
        : "Parameter 'response_format' must be 'b64_json'.",
      { param: "response_format" },
    );
  }

  const size = typeof parsed.size === "string" ? parsed.size.trim() : undefined;
  if (parsed.size !== undefined && size !== "auto" && !(size && size in IMAGE_SIZE_ASPECT_RATIOS)) {
    return writeOpenAIImageError(
      res,
      400,
      `Parameter 'size' must be 'auto' or one of: ${Object.keys(IMAGE_SIZE_ASPECT_RATIOS).join(", ")}.`,
      { param: "size" },
    );
  }

  const outputFormat = parsed.output_format;
  if (
    outputFormat !== undefined &&
    outputFormat !== "png" &&
    outputFormat !== "jpeg" &&
    outputFormat !== "jpg" &&
    outputFormat !== "webp"
  ) {
    return writeOpenAIImageError(
      res,
      400,
      "Parameter 'output_format' must be one of: png, jpeg, jpg, webp.",
      { param: "output_format" },
    );
  }

  const auth = await authenticateVirtualKey(req, model);
  if (!auth.authenticated) {
    sendAuthErrorResponse(res, auth);
    return;
  }
  const apiKeyHash = auth.key?.tokenHash || (auth.rawKey ? hashKey(auth.rawKey) : null);

  if (isRequestOff(rotator, { model })) return openAIModelOff(res, model);

  const generationConfig: Record<string, unknown> = {
    responseModalities: ["IMAGE"],
  };
  const aspectRatio = size ? imageAspectRatioForSize(size) : null;
  if (aspectRatio) generationConfig.imageConfig = { aspectRatio };

  // Distinct generations must not collapse into one idempotent result.
  if (n > 1) req.headers["x-rotator-no-deduplicate"] = "true";

  const started = Date.now();
  const data: Array<{ b64_json: string }> = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let lastContext: RotationAttemptContext | undefined;
  let lastRetries: number | undefined;
  let lastDeduplicated: boolean | undefined;
  let lastCompressionStats: CompressionStats | null | undefined;

  while (data.length < n) {
    const body: RequestBody = {
      model,
      project: "",
      request: {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig,
      },
    };
    const result = await completeViaRotator(req, res, rotator, body, "none", {
      callType: "image_generation",
      apiKeyHash,
      requesterIp: req.socket?.remoteAddress || null,
      rawRequest: parsed,
    });
    if (result.status !== 200) {
      const compact = compactSessionResponse(result.status, result.errorText);
      if (compact) return writeJson(res, compact.status, compact.body, compact.headers);
      const retrySec = extractRetryAfterSeconds(result.errorText);
      const headers: Record<string, string> = retrySec ? { "Retry-After": String(retrySec) } : {};
      const message = retrySec
        ? rateLimitMessage(retrySec, result.retrySameAccountOnly)
        : result.errorText || "Upstream error";
      return writeOpenAIImageError(res, result.status, message, {
        type: result.status === 429 ? "rate_limit_error" : "server_error",
        code: result.status === 429 ? "rate_limit_exceeded" : null,
        headers,
      });
    }
    if (result.streamed) return;
    lastContext = result.context;
    lastRetries = result.context?.retries;
    lastDeduplicated = result.isDeduplicated;
    lastCompressionStats = result.compressionStats;
    inputTokens += result.completion.inputTokens;
    outputTokens += result.completion.outputTokens;

    const images = (result.completion.geminiParts ?? []).flatMap((part) => {
      if (!isRecord(part) || !isRecord(part.inlineData)) return [];
      const { mimeType, data: bytes } = part.inlineData;
      if (
        typeof mimeType !== "string" ||
        !mimeType.startsWith("image/") ||
        typeof bytes !== "string" ||
        !bytes
      ) {
        return [];
      }
      return [bytes];
    });
    if (images.length === 0) {
      return writeOpenAIImageError(
        res,
        502,
        `Upstream model '${model}' returned no image for this prompt.`,
        { type: "server_error", code: "upstream_no_image" },
      );
    }
    for (const b64 of images.slice(0, n - data.length)) {
      data.push({ b64_json: b64 });
    }
  }

  const totalMs = Date.now() - started;
  const rotatorHeaders = buildRotatorResponseHeaders({
    accountLabel: lastContext?.label,
    model,
    requestedModel: lastContext?.requestedModel,
    selectedProvider: lastContext?.providerId,
    latencyMs: totalMs,
    ttfbMs: totalMs,
    inputTokens,
    outputTokens,
    healthScore: lastContext?.account?.healthScore,
    routingPolicy: rotator?.getConfig?.()?.routingPolicy || "timer-first",
    idempotencyHit: lastDeduplicated,
    retries: lastRetries,
    compression: getCompressionHeaderOpts(lastCompressionStats),
  });
  writeJson(
    res,
    200,
    {
      created: Math.floor(Date.now() / 1000),
      data,
      ...(size && size !== "auto" ? { size } : {}),
      usage: {
        total_tokens: inputTokens + outputTokens,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        input_tokens_details: { text_tokens: inputTokens, image_tokens: 0 },
      },
    },
    rotatorHeaders,
  );
}

/** Dashboard inference: authorization is checked here, never from a client flag. */
export async function handlePlaygroundChatCompletions(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
): Promise<void> {
  if (!requireAdmin(req, res)) return;
  if (!isSameOriginRequest(req)) {
    return writeJson(res, 403, { error: { message: "Playground requests must come from the dashboard's own origin" } });
  }
  res.setHeader("Cache-Control", "no-store");
  req.headers["x-rotator-no-deduplicate"] = "true";
  await handleChatCompletions(req, res, rotator, true);
}

export async function handleOpenAIChatCompletions(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
): Promise<void> {
  await handleChatCompletions(req, res, rotator, false);
}

interface AutoChatRecoveryState {
  failedCandidates: string[];
  lastFailure?: { status: number; message: string };
}

const MAX_AUTO_CHAT_ATTEMPTS = 3;

function isRecoverableAutoChatFailure(
  status: number,
  errorText: string | undefined,
  model: string,
  provider: string,
): boolean {
  if (errorText === "Auto Ollama produced no useful output before commitment") return true;
  if ([402, 404, 408, 429, 503].includes(status)) return true;
  if (
    status === 400 &&
    provider === "openai-codex" &&
    classifyAccessObservation(status, errorText ?? "", false, provider, model) ===
      "model-unavailable"
  ) return true;
  return status >= 500 && status <= 599 && errorText !== "Upstream request failed";
}

function describeAutoRecoveryFailure(
  status: number,
  errorText: string | undefined,
  provider: string,
): string {
  if (
    errorText === "Auto Ollama produced no useful output before commitment" ||
    errorText === "Ollama completed without a final answer or tool call"
  ) return "Ollama completed without a final answer or tool call";
  if (status === 402) return "Selected provider rejected the model for payment or plan reasons";
  if (status === 408) return "Selected provider timed out";
  if (status === 429) return "Selected provider is rate limited";
  if (status === 404) return "Selected model is unavailable";
  if (status === 400 && provider === "openai-codex") return "Selected Codex model is unavailable to this account";
  if (status === 503) return "Selected provider is temporarily unavailable";
  return "Selected model failed before the response began";
}

async function recoverAutoChatCandidate(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
  dashboardAdmin: boolean,
  input: unknown,
  state: AutoChatRecoveryState | undefined,
  failedModel: string | undefined,
  failedProvider: string | undefined,
  status: number,
  errorText: string | undefined,
): Promise<boolean> {
  if (
    !failedModel || !failedProvider ||
    !isRecoverableAutoChatFailure(status, errorText, failedModel, failedProvider) ||
    res.headersSent || req.aborted || res.destroyed
  ) return false;

  const failedCandidates = new Set(state?.failedCandidates ?? []);
  const failedKey = autoCandidateKey(failedProvider, failedModel);
  if (failedCandidates.has(failedKey)) return false;
  failedCandidates.add(failedKey);
  if (failedCandidates.size >= MAX_AUTO_CHAT_ATTEMPTS) return false;

  console.info("[tuxevil-rotator]", JSON.stringify({
    event: "auto-candidate-recovery",
    failed_provider: failedProvider,
    failed_model: failedModel,
    failed_status: status,
    failed_candidates: failedCandidates.size,
    max_attempts: MAX_AUTO_CHAT_ATTEMPTS,
    recovery_reason: errorText === "Auto Ollama produced no useful output before commitment"
      ? "empty-output"
      : status === 402
        ? "payment-or-plan"
        : "upstream-availability",
  }));
  await handleChatCompletions(req, res, rotator, dashboardAdmin, input, {
    failedCandidates: [...failedCandidates],
    lastFailure: { status, message: describeAutoRecoveryFailure(status, errorText, failedProvider) },
  });
  return true;
}

async function handleChatCompletions(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
  dashboardAdmin: boolean,
  retryInput?: unknown,
  recoveryState?: AutoChatRecoveryState,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = retryInput ?? await readJsonBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError)
      return writeJson(res, 413, {
        error: { message: "Payload too large", type: "invalid_request_error" },
      });
    return writeJson(res, 400, {
      error: { message: "Invalid JSON body", type: "invalid_request_error" },
    });
  }
  const validation = validateOpenAIChatCompletionRequest(
    normalizeOpenAIChatCompletionRequest(parsed),
  );
  if (!validation.ok)
    return writeJson(res, 400, {
      error: {
        message: validation.errors.join("; "),
        type: "invalid_request_error",
      },
    });

  const requestedModel = validation.value.model;
  const autoRequested = isAutoModel(requestedModel);
  const auth = dashboardAdmin
    ? { authenticated: true, key: null, rawKey: undefined }
    : await authenticateVirtualKey(req, autoRequested ? undefined : requestedModel);
  if (!auth.authenticated) {
    sendAuthErrorResponse(res, auth);
    return;
  }
  const apiKeyHash = auth.key?.tokenHash || (auth.rawKey ? hashKey(auth.rawKey) : null);

  const autoSelection = autoRequested
    ? await resolveAutoModel(
      rotator,
      "openai-chat",
      validation.value,
      auth,
      new Set(recoveryState?.failedCandidates ?? []),
    )
    : null;
  if (autoRequested && !autoSelection) {
    if (recoveryState?.lastFailure) {
      return writeJson(res, recoveryState.lastFailure.status, {
        error: { message: recoveryState.lastFailure.message, type: "upstream_error" },
      });
    }
    return writeJson(res, 503, {
      error: { message: "No compatible model is currently available", type: "upstream_error" },
    });
  }
  if (autoSelection && !authorizeResolvedAutoModel(res, auth, autoSelection.model)) return;
  const route: CompatRoute = autoSelection
    ? { off: false, providerId: autoSelection.providerId, pinned: true }
    : compatRoute(rotator, requestedModel);
  if (route.off) return openAIModelOff(res, requestedModel);
  const routedRequest = autoSelection
    ? { ...validation.value, model: autoSelection.model }
    : { ...validation.value, model: route.modelId ?? requestedModel };

  if (route.providerId === "openai-codex") {
    await serveCodexChat(req, res, rotator, routedRequest, {
      callType: "chat_completion",
      apiKeyHash,
      requesterIp: req.socket?.remoteAddress || null,
      rawRequest: validation.value,
      providerId: autoSelection?.providerId,
      requestedModel: autoRequested ? requestedModel : undefined,
      selectionMode: autoSelection?.mode,
      selectionConfidence: autoSelection?.confidence,
      selectionReason: autoSelection?.reason,
      autoRecovery: autoRequested
        ? (status, context, errorText) => recoverAutoChatCandidate(
          req,
          res,
          rotator,
          dashboardAdmin,
          validation.value,
          recoveryState,
          context?.selectedModel ?? autoSelection?.model,
          context?.providerId ?? autoSelection?.providerId,
          status,
          errorText,
        )
        : undefined,
    });
    return;
  }

  const compMode = parseCompressionMode(
    req.headers["x-rotator-compression"],
    rotator?.getConfig?.()?.compressionMode,
  );
  const compRes = applyPromptCompression(
    routedRequest.messages,
    compMode,
    { model: routedRequest.model },
  );
  const chatReq = compRes.stats
    ? { ...routedRequest, messages: compRes.messages }
    : routedRequest;

  const started = Date.now();
  const streamMode = routedRequest.stream ? "openai" : "none";
  const bodyToForward: RequestBody = route.providerId === OPENCODE_ZEN_PROVIDER_ID
    ? { project: "", model: chatReq.model, request: chatReq, requestType: "openai-chat" }
    : (route.providerId === "ollama"
      ? openAIToOllamaBody(chatReq)
      : openAIToAntigravityBody(chatReq));
  if (route.pinned) bodyToForward.providerId = route.providerId;
  if (isRequestOff(rotator, bodyToForward)) return openAIModelOff(res, requestedModel);
  if (autoSelection) {
    bodyToForward.displayModel = requestedModel;
    bodyToForward.providerId = autoSelection.providerId;
    bodyToForward.selectionMode = autoSelection.mode;
    bodyToForward.selectionConfidence = autoSelection.confidence;
    bodyToForward.selectionReason = autoSelection.reason;
  }
  const result = await completeViaRotator(
    req,
    res,
    rotator,
    bodyToForward,
    streamMode,
    {
      callType: "chat_completion",
      apiKeyHash,
      requesterIp: req.socket?.remoteAddress || null,
      rawRequest: validation.value,
      compressionStats: compRes.stats,
      autoRecoveryEnabled: autoRequested,
      conversation: { model: routedRequest.model, messages: validation.value.messages, tools: validation.value.tools },
    },
  );
  if (autoRequested && !result.retrySameAccountOnly && await recoverAutoChatCandidate(
    req,
    res,
    rotator,
    dashboardAdmin,
    validation.value,
    recoveryState,
    result.context?.selectedModel ?? autoSelection?.model ?? bodyToForward.model,
    result.context?.providerId ?? autoSelection?.providerId,
    result.status,
    result.errorText,
  )) {
    return;
  }
  if (result.status !== 200) {
    logCompatFailure("OpenAI", result.status, validation.value.model);
    if (!res.headersSent) {
      const compact = compactSessionResponse(result.status, result.errorText);
      if (compact) return writeJson(res, compact.status, compact.body, compact.headers);
      const retrySec = extractRetryAfterSeconds(result.errorText);
      const headers: Record<string, string> = retrySec ? { "Retry-After": String(retrySec) } : {};
      const message = retrySec
        ? rateLimitMessage(retrySec, result.retrySameAccountOnly)
        : (result.errorText || "Upstream error");
      return writeJson(res, result.status, {
        error: {
          message,
          type: result.status === 429 ? "rate_limit_error" : "upstream_error",
          param: null,
          code: result.status === 429 ? "rate_limit_exceeded" : "upstream_error",
          ...(retrySec ? { retry_after_seconds: retrySec } : {}),
        },
      }, headers);
    }
    return;
  }
  if (result.streamed) {
    return;
  }
  const hasToolCalls =
    result.completion.toolCalls && result.completion.toolCalls.length > 0;
  const totalMs = Date.now() - started;
  const ttfbMs = result.completion.firstByteMs ?? totalMs;
  const rotatorHeaders = buildRotatorResponseHeaders({
    accountLabel: result.context?.label,
    model: autoRequested ? result.context?.selectedModel ?? routedRequest.model : requestedModel,
    requestedModel: result.context?.requestedModel,
    selectedProvider: result.context?.providerId,
    modelSelection: result.context?.selectionMode,
    selectionConfidence: result.context?.selectionConfidence,
    selectionReason: result.context?.selectionReason,
    latencyMs: totalMs,
    ttfbMs,
    inputTokens: result.completion.inputTokens,
    outputTokens: result.completion.outputTokens,
    healthScore: result.context?.account?.healthScore,
    routingPolicy: rotator?.getConfig?.()?.routingPolicy || "timer-first",
    idempotencyHit: result.isDeduplicated,
    retries: result.context?.retries,
  });
  writeJson(res, 200, {
    id: `chatcmpl-${started.toString(36)}`,
    object: "chat.completion",
    created: Math.floor(started / 1000),
    model: autoRequested ? result.context?.selectedModel ?? routedRequest.model : requestedModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          ...(hasToolCalls
            ? { content: null, tool_calls: result.completion.toolCalls }
            : { content: result.completion.text }),
          ...(result.completion.thinkingText
            ? { reasoning_content: result.completion.thinkingText }
            : {}),
        },
        finish_reason: hasToolCalls
          ? "tool_calls"
          : result.completion.finishReason === "MAX_TOKENS"
            ? "length"
            : result.completion.finishReason === "SAFETY"
              ? "content_filter"
              : "stop",
      },
    ],
    usage: {
      prompt_tokens: result.completion.inputTokens,
      completion_tokens: result.completion.outputTokens,
      total_tokens:
        result.completion.inputTokens + result.completion.outputTokens,
      ...(result.completion.cachedTokens !== undefined
        ? { prompt_tokens_details: { cached_tokens: result.completion.cachedTokens } }
        : {}),
    },
  }, rotatorHeaders);
}

export async function handleOpenAIResponsesCreate(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = await readJsonBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError)
      return writeJson(res, 413, {
        error: { message: "Payload too large", type: "invalid_request_error" },
      });
    return writeJson(res, 400, {
      error: { message: "Invalid JSON body", type: "invalid_request_error" },
    });
  }

  const normalized = normalizeOpenAIResponsesRequest(parsed);
  const validation = validateOpenAIResponsesRequest(normalized);
  if (!validation.ok)
    return writeJson(res, 400, {
      error: {
        message: validation.errors.join("; "),
        type: "invalid_request_error",
      },
    });

  const requestedModel = validation.value.model;
  const autoRequested = isAutoModel(requestedModel);
  const auth = await authenticateVirtualKey(req, autoRequested ? undefined : requestedModel);
  if (!auth.authenticated) {
    sendAuthErrorResponse(res, auth);
    return;
  }
  const apiKeyHash = auth.key?.tokenHash || (auth.rawKey ? hashKey(auth.rawKey) : null);

  const autoSelection = autoRequested
    ? await resolveAutoModel(rotator, "openai-responses", validation.value, auth)
    : null;
  if (autoRequested && !autoSelection) {
    return writeJson(res, 503, {
      error: { message: "No compatible model is currently available", type: "upstream_error" },
    });
  }
  if (autoSelection && !authorizeResolvedAutoModel(res, auth, autoSelection.model)) return;
  const route: CompatRoute = autoSelection
    ? { off: false, providerId: autoSelection.providerId, pinned: true }
    : compatRoute(rotator, requestedModel);
  if (route.off) return openAIModelOff(res, requestedModel);
  const routedValidation = autoSelection
    ? { ...validation.value, model: autoSelection.model }
    : { ...validation.value, model: route.modelId ?? requestedModel };

  if (route.providerId === "openai-codex") {
    await serveCodexResponses(req, res, rotator, routedValidation, {
      callType: "responses",
      apiKeyHash,
      requesterIp: req.socket?.remoteAddress || null,
      rawRequest: validation.value,
      providerId: autoSelection?.providerId,
      requestedModel: autoRequested ? requestedModel : undefined,
      selectionMode: autoSelection?.mode,
      selectionConfidence: autoSelection?.confidence,
      selectionReason: autoSelection?.reason,
    });
    return;
  }

  let converted: ResponsesConversionResult;
  try {
    converted = convertResponsesToChatRequest(routedValidation);
  } catch {
    return writeJson(res, 400, {
      error: {
        message: "Invalid responses request",
        type: "invalid_request_error",
      },
    });
  }

  const responseId = makeCompatId("resp");
  const createdAt = Math.floor(Date.now() / 1000);
  const compMode = parseCompressionMode(
    req.headers["x-rotator-compression"],
    rotator?.getConfig?.()?.compressionMode,
  );
  const compRes = applyPromptCompression(
    converted.chatRequest.messages,
    compMode,
    { model: converted.chatRequest.model },
  );
  const chatRequest = compRes.stats
    ? { ...converted.chatRequest, messages: compRes.messages }
    : converted.chatRequest;

  const requestBody: RequestBody = route.providerId === OPENCODE_ZEN_PROVIDER_ID
    ? { project: "", model: chatRequest.model, request: chatRequest, requestType: "openai-responses" }
    : (route.providerId === "ollama"
      ? openAIToOllamaBody(chatRequest)
      : openAIToAntigravityBody(chatRequest));
  if (route.pinned) requestBody.providerId = route.providerId;
  if (isRequestOff(rotator, requestBody)) return openAIModelOff(res, requestedModel);
  if (autoSelection) {
    requestBody.displayModel = requestedModel;
    requestBody.providerId = autoSelection.providerId;
    requestBody.selectionMode = autoSelection.mode;
    requestBody.selectionConfidence = autoSelection.confidence;
    requestBody.selectionReason = autoSelection.reason;
  }
  requestBody.requestId = responseId;

  if (validation.value.store !== false) {
    const expiresAt = Date.now() + 6 * 60 * 60 * 1000;
    setStoredResponse(responseId, {
      response: buildResponsesResponse(
        routedValidation,
        responseId,
        createdAt,
        { text: "", inputTokens: 0, outputTokens: 0, toolCalls: [] },
        "in_progress",
        converted.previousResponseId,
      ),
      inputItems: converted.inputItems,
      conversationMessages: converted.conversationMessages as unknown as Array<
        Record<string, unknown>
      >,
      callIdToName: {},
      expiresAt,
    });
  }

  if (validation.value.stream) {
    const result = await completeResponsesViaRotator(
      req,
      res,
      rotator,
      routedValidation,
      requestBody,
      responseId,
      converted.previousResponseId,
      {
        callType: "responses",
        apiKeyHash,
        requesterIp: req.socket?.remoteAddress || null,
        rawRequest: validation.value,
        compressionStats: compRes.stats,
        conversation: {
          model: validation.value.model,
          messages: converted.conversationMessages,
          tools: validation.value.tools,
        },
      },
    );
    if (result.status !== 200) {
      responsesStore.delete(responseId);
      const compact = compactSessionResponse(result.status, result.errorText);
      if (compact && !res.headersSent) return writeJson(res, compact.status, compact.body, compact.headers);
      if (!res.headersSent)
        return writeJson(res, result.status, {
          error: {
            message: result.errorText || "Upstream error",
            type: "upstream_error",
          },
        });
      return;
    }
    if (validation.value.store !== false) {
      const responseObject = buildResponsesResponse(
        routedValidation,
        responseId,
        createdAt,
        result.completion,
        "completed",
        converted.previousResponseId,
      );
      saveResponsesEntry(
        responseObject,
        converted.inputItems,
        converted.conversationMessages,
        result.completion,
      );
    }
    return;
  }

  const result = await completeViaRotator(
    req,
    res,
    rotator,
    requestBody,
    "none",
    {
      callType: "responses",
      apiKeyHash,
      requesterIp: req.socket?.remoteAddress || null,
      rawRequest: validation.value,
      compressionStats: compRes.stats,
      conversation: { model: validation.value.model, messages: converted.conversationMessages, tools: validation.value.tools },
    },
  );
  if (result.status !== 200) {
    responsesStore.delete(responseId);
    const compact = compactSessionResponse(result.status, result.errorText);
    if (compact) return writeJson(res, compact.status, compact.body, compact.headers);
    const retrySec = extractRetryAfterSeconds(result.errorText);
    const headers: Record<string, string> = retrySec ? { "Retry-After": String(retrySec) } : {};
    const message = retrySec
      ? rateLimitMessage(retrySec, result.retrySameAccountOnly)
      : (result.errorText || "Upstream error");
    return writeJson(res, result.status, {
      error: {
        message,
        type: result.status === 429 ? "rate_limit_error" : "upstream_error",
      },
    }, headers);
  }

  const responseObject = buildResponsesResponse(
    routedValidation,
    responseId,
    createdAt,
    result.completion,
    "completed",
    converted.previousResponseId,
  );
  if (validation.value.store !== false) {
    saveResponsesEntry(
      responseObject,
      converted.inputItems,
      converted.conversationMessages,
      result.completion,
    );
  } else {
    responsesStore.delete(responseId);
  }
  const totalMs = Date.now() - (createdAt * 1000);
  const ttfbMs = result.completion.firstByteMs ?? totalMs;
  const rotatorHeaders = buildRotatorResponseHeaders({
    accountLabel: result.context?.label,
    model: autoRequested ? result.context?.selectedModel ?? routedValidation.model : requestedModel,
    requestedModel: result.context?.requestedModel,
    selectedProvider: result.context?.providerId,
    modelSelection: result.context?.selectionMode,
    selectionConfidence: result.context?.selectionConfidence,
    selectionReason: result.context?.selectionReason,
    latencyMs: totalMs,
    ttfbMs,
    inputTokens: result.completion.inputTokens,
    outputTokens: result.completion.outputTokens,
    healthScore: result.context?.account?.healthScore,
    routingPolicy: rotator?.getConfig?.()?.routingPolicy || "timer-first",
    idempotencyHit: result.isDeduplicated,
    retries: result.context?.retries,
  });
  writeJson(res, 200, responseObject, rotatorHeaders);
}

export function handleOpenAIResponsesRetrieve(
  _req: IncomingMessage,
  res: ServerResponse,
  responseId: string,
): void {
  const entry = getStoredResponse(responseId);
  if (!entry)
    return writeJson(res, 404, {
      error: {
        message: `Response not found: ${responseId}`,
        type: "invalid_request_error",
      },
    });
  writeJson(res, 200, entry.response);
}

export function handleOpenAIResponsesDelete(
  _req: IncomingMessage,
  res: ServerResponse,
  responseId: string,
): void {
  writeJson(res, 200, {
    id: responseId,
    object: "response.deleted",
    deleted: responsesStore.delete(responseId),
  });
}

export function handleOpenAIResponsesCancel(
  _req: IncomingMessage,
  res: ServerResponse,
  responseId: string,
): void {
  const entry = getStoredResponse(responseId);
  if (!entry)
    return writeJson(res, 404, {
      error: {
        message: `Response not found: ${responseId}`,
        type: "invalid_request_error",
      },
    });
  if (entry.response.status === "in_progress")
    entry.response.status = "cancelled";
  writeJson(res, 200, entry.response);
}

export function handleOpenAIResponsesInputItems(
  _req: IncomingMessage,
  res: ServerResponse,
  responseId: string,
): void {
  const entry = getStoredResponse(responseId);
  if (!entry)
    return writeJson(res, 404, {
      error: {
        message: `Response not found: ${responseId}`,
        type: "invalid_request_error",
      },
    });
  writeJson(res, 200, {
    object: "list",
    data: entry.inputItems,
    has_more: false,
    first_id: entry.inputItems[0]?.id ?? null,
    last_id: entry.inputItems.at(-1)?.id ?? null,
  });
}

export async function handleAnthropicMessages(
  req: IncomingMessage,
  res: ServerResponse,
  rotator: AccountRotator,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = await readJsonBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError)
      return writeJson(res, 413, {
        type: "error",
        error: { type: "invalid_request_error", message: "Payload too large" },
      });
    return writeJson(res, 400, {
      type: "error",
      error: { type: "invalid_request_error", message: "Invalid JSON body" },
    });
  }
  const validation = validateAnthropicMessagesRequest(
    normalizeAnthropicMessagesRequest(parsed),
  );
  if (!validation.ok)
    return writeJson(res, 400, {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: validation.errors.join("; "),
      },
    });

  const requestedModel = validation.value.model;
  const autoRequested = isAutoModel(requestedModel);
  const auth = await authenticateVirtualKey(req, autoRequested ? undefined : requestedModel);
  if (!auth.authenticated) {
    sendAuthErrorResponse(res, auth);
    return;
  }
  const apiKeyHash = auth.key?.tokenHash || (auth.rawKey ? hashKey(auth.rawKey) : null);

  const autoSelection = autoRequested
    ? await resolveAutoModel(rotator, "anthropic", validation.value, auth)
    : null;
  if (autoRequested && !autoSelection) {
    return writeJson(res, 503, {
      type: "error",
      error: { type: "overloaded_error", message: "No compatible model is currently available" },
    });
  }
  if (autoSelection && !authorizeResolvedAutoModel(res, auth, autoSelection.model)) return;
  const route: CompatRoute = autoSelection
    ? { off: false, providerId: autoSelection.providerId, pinned: true }
    : compatRoute(rotator, requestedModel);
  const anthropicModelOff = () =>
    writeJson(res, 404, {
      type: "error",
      error: { type: "not_found_error", message: modelOffMessage(requestedModel) },
    });
  if (route.off) return anthropicModelOff();
  const routedValidation = autoSelection
    ? { ...validation.value, model: autoSelection.model }
    : { ...validation.value, model: route.modelId ?? requestedModel };
  if (route.providerId === "openai-codex") {
    return writeJson(res, 400, {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: `The model '${requestedModel}' is served by OpenAI Codex, which this rotator offers only through /v1/chat/completions and /v1/responses.`,
      },
    });
  }

  const compMode = parseCompressionMode(
    req.headers["x-rotator-compression"],
    rotator?.getConfig?.()?.compressionMode,
  );
  const compRes = applyPromptCompression(
    routedValidation.messages as ChatMessage[],
    compMode,
    { model: routedValidation.model },
  );
  const anthropicReq = compRes.stats
    ? {
        ...routedValidation,
        messages: compRes.messages as typeof routedValidation.messages,
      }
    : routedValidation;

  const started = Date.now();
  const streamMode = routedValidation.stream ? "anthropic" : "none";
  const bodyToForward: RequestBody = route.providerId === OPENCODE_ZEN_PROVIDER_ID
    ? { project: "", model: anthropicReq.model, request: anthropicToOpenAIChatRequest(anthropicReq), requestType: "anthropic" }
    : (route.providerId === "ollama"
      ? anthropicToOllamaBody(anthropicReq)
      : anthropicToAntigravityBody(anthropicReq));
  if (route.pinned) bodyToForward.providerId = route.providerId;
  if (isRequestOff(rotator, bodyToForward)) return anthropicModelOff();
  if (autoSelection) {
    bodyToForward.displayModel = requestedModel;
    bodyToForward.providerId = autoSelection.providerId;
    bodyToForward.selectionMode = autoSelection.mode;
    bodyToForward.selectionConfidence = autoSelection.confidence;
    bodyToForward.selectionReason = autoSelection.reason;
  }
  const result = await completeViaRotator(
    req,
    res,
    rotator,
    bodyToForward,
    streamMode,
    {
      callType: "anthropic",
      apiKeyHash,
      requesterIp: req.socket?.remoteAddress || null,
      rawRequest: validation.value,
      compressionStats: compRes.stats,
      // The validator keeps `tools` at runtime; the Anthropic type omits it.
      conversation: { model: anthropicReq.model, messages: anthropicReq.messages, tools: (routedValidation as Record<string, unknown>).tools },
    },
  );
  if (result.status !== 200) {
    logCompatFailure("Anthropic", result.status, validation.value.model);
    if (!res.headersSent) {
      const compact = compactSessionResponse(result.status, result.errorText);
      if (compact) {
        return writeJson(res, compact.status, {
          type: "error",
          error: { type: "invalid_request_error", message: String((compact.body.error as { message: string }).message) },
        }, compact.headers);
      }
      const retrySec = extractRetryAfterSeconds(result.errorText);
      const headers: Record<string, string> = retrySec ? { "Retry-After": String(retrySec) } : {};
      const message = retrySec
        ? rateLimitMessage(retrySec, result.retrySameAccountOnly)
        : (result.errorText || "Upstream error");
      return writeJson(res, result.status, {
        type: "error",
        error: {
          type: result.status === 429 ? "rate_limit_error" : "upstream_error",
          message,
        },
      }, headers);
    }
    return;
  }
  if (result.streamed) {
    return;
  }
  const contentBlocks: Array<Record<string, unknown>> = [];
  if (result.completion.thinkingText) {
    contentBlocks.push({
      type: "thinking",
      thinking: result.completion.thinkingText,
    });
  }
  if (result.completion.text) {
    contentBlocks.push({ type: "text", text: result.completion.text });
  }
  if (result.completion.toolCalls && result.completion.toolCalls.length > 0) {
    for (const tc of result.completion.toolCalls) {
      const parsedInput = toolArgumentsToObject(tc.function.arguments);
      contentBlocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.function.name,
        input: parsedInput,
      });
    }
  }
  const stopReason =
    result.completion.toolCalls && result.completion.toolCalls.length > 0
      ? "tool_use"
      : "end_turn";
  const totalMs = Date.now() - started;
  const ttfbMs = result.completion.firstByteMs ?? totalMs;
  const rotatorHeaders = buildRotatorResponseHeaders({
    accountLabel: result.context?.label,
    model: autoRequested ? result.context?.selectedModel ?? routedValidation.model : requestedModel,
    requestedModel: result.context?.requestedModel,
    selectedProvider: result.context?.providerId,
    modelSelection: result.context?.selectionMode,
    selectionConfidence: result.context?.selectionConfidence,
    selectionReason: result.context?.selectionReason,
    latencyMs: totalMs,
    ttfbMs,
    inputTokens: result.completion.inputTokens,
    outputTokens: result.completion.outputTokens,
    healthScore: result.context?.account?.healthScore,
    routingPolicy: rotator?.getConfig?.()?.routingPolicy || "timer-first",
    idempotencyHit: result.isDeduplicated,
    retries: result.context?.retries,
  });
  writeJson(res, 200, {
    id: `msg_${started.toString(36)}`,
    type: "message",
    role: "assistant",
    model: autoRequested ? result.context?.selectedModel ?? routedValidation.model : requestedModel,
    content: contentBlocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: result.completion.inputTokens,
      output_tokens: result.completion.outputTokens,
      ...(result.completion.cachedTokens !== undefined
        ? { cache_read_input_tokens: result.completion.cachedTokens }
        : {}),
    },
  }, rotatorHeaders);
}
