// OpenCode Zen provider model catalog and endpoint constants.
//
// The live catalog is discovered from `/zen/v1/models` (public, no key
// required). The curated list below is only a fallback for cold starts,
// offline runs, and malformed upstream responses.

export const OPENCODE_ZEN_BASE_URL = "https://opencode.ai/zen/v1";
export const OPENCODE_ZEN_MODELS_URL = "https://opencode.ai/zen/v1/models";
export const OPENCODE_ZEN_CHAT_URL = "https://opencode.ai/zen/v1/chat/completions";
export const OPENCODE_ZEN_RESPONSES_URL = "https://opencode.ai/zen/v1/responses";
export const OPENCODE_ZEN_USER_AGENT =
  "opencode/1.18.31 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14";

export const OPENCODE_ZEN_FREE_MODELS = [
  "big-pickle",
  "mimo-v2.5-free",
  "ling-3.0-flash-fin-free",
  "nemotron-3-ultra-free",
  "nemotron-3.5-lightning-free",
  "muse-spark-1.3-contributor-free",
] as const;

export const OPENCODE_ZEN_RESPONSES_MODELS = [
  "muse-spark-1.3-contributor-free",
] as const;

/** Upstream wire format the rotator forwards this model with. */
export type OpenCodeZenApi = "chat-completions" | "responses";

export interface OpenCodeZenModelSpec {
  id: string;
  contextWindow: number;
  free: boolean;
  api: OpenCodeZenApi;
  multimodal: boolean;
  tools: boolean;
  reasoning: boolean;
  /** Built into the rotator, or discovered from the live catalog. */
  source: "catalog" | "discovered";
}

// TODO: replace placeholders with per-model official context windows once
// OpenCode publishes specs at https://opencode.ai/zen or /docs/models. The
// live catalog carries the real `limit.context`, so these only matter before
// the first successful discovery.
const OPENCODE_ZEN_DEFAULT_CONTEXT_WINDOW = 128_000;
// Defend routing against an upstream reporting an absurd context value.
const OPENCODE_ZEN_MAX_CONTEXT_WINDOW = 2_000_000;
const OPENCODE_ZEN_MODEL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export const OPENCODE_ZEN_CATALOG: OpenCodeZenModelSpec[] = OPENCODE_ZEN_FREE_MODELS.map(
  (id) => ({
    id,
    contextWindow: OPENCODE_ZEN_DEFAULT_CONTEXT_WINDOW,
    free: true,
    api: (OPENCODE_ZEN_RESPONSES_MODELS as readonly string[]).includes(id)
      ? "responses"
      : "chat-completions",
    multimodal: false,
    tools: true,
    reasoning: false,
    source: "catalog",
  }),
);

let discoveredModels: OpenCodeZenModelSpec[] = [];

const OPENCODE_ZEN_CURATED_IDS = new Set<string>(OPENCODE_ZEN_FREE_MODELS);

/** Replace the discovered catalog. Empty input keeps the curated fallback. */
export function setDiscoveredOpenCodeZenModels(models: OpenCodeZenModelSpec[]): void {
  const merged = new Map<string, OpenCodeZenModelSpec>();
  for (const model of models) {
    if (!OPENCODE_ZEN_MODEL_ID_PATTERN.test(model.id)) continue;
    // Curated ids keep their built-in status (and historical routing priority)
    // even when the live catalog refreshes their metadata.
    merged.set(model.id, {
      ...model,
      source: OPENCODE_ZEN_CURATED_IDS.has(model.id) ? "catalog" : "discovered",
    });
  }
  discoveredModels = [...merged.values()];
}

/** Test helper: drop discovered models and fall back to the curated list. */
export function clearDiscoveredOpenCodeZenModels(): void {
  discoveredModels = [];
}

/** Live models when discovery succeeded, curated fallback otherwise. */
export function getOpenCodeZenModels(): OpenCodeZenModelSpec[] {
  return discoveredModels.length > 0 ? discoveredModels : OPENCODE_ZEN_CATALOG;
}

export function getOpenCodeZenModelSpec(model: string): OpenCodeZenModelSpec | undefined {
  const wanted = model.trim().toLowerCase();
  if (!wanted) return undefined;
  return getOpenCodeZenModels().find((entry) => entry.id.toLowerCase() === wanted);
}

export function getOpenCodeZenContextWindow(model: string): number {
  return getOpenCodeZenModelSpec(model)?.contextWindow ?? OPENCODE_ZEN_DEFAULT_CONTEXT_WINDOW;
}

export function isOpenCodeZenModel(model: string): boolean {
  if (!model) return false;
  if (getOpenCodeZenModelSpec(model)) return true;
  // Unknown free-tier ids are still routable by name before discovery catches up.
  return model.trim().endsWith("-free");
}

export function isOpenCodeZenResponsesModel(model: string): boolean {
  return getOpenCodeZenModelSpec(model)?.api === "responses";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function parseModel(value: unknown): OpenCodeZenModelSpec | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  if (typeof id !== "string" || !OPENCODE_ZEN_MODEL_ID_PATTERN.test(id)) return null;
  // Only chat models fit the rotator's chat/responses surfaces. Embeddings,
  // images, videos, realtime, transcription and decision models are skipped.
  if (value.type !== "chat") return null;

  const api = isRecord(value.api) ? value.api : {};
  const wire: OpenCodeZenApi | null = Object.prototype.hasOwnProperty.call(
    api,
    "chat-completions",
  )
    ? "chat-completions"
    : Object.prototype.hasOwnProperty.call(api, "responses")
      ? "responses"
      : null;
  // Claude (`messages`) and Gemini (`generate-content`) models need wire
  // formats the OpenCode Zen forwarder does not implement yet.
  if (!wire) return null;

  const limit = isRecord(value.limit) ? value.limit : {};
  const contextWindow = Math.min(
    positiveNumber(limit.context) ?? OPENCODE_ZEN_DEFAULT_CONTEXT_WINDOW,
    OPENCODE_ZEN_MAX_CONTEXT_WINDOW,
  );

  const cost = isRecord(value.cost) ? value.cost : {};
  const textCost = isRecord(cost.text) ? cost.text : {};
  const outputCost = isRecord(textCost.output) ? textCost.output : {};
  const outputPrice = typeof outputCost.price === "number" ? outputCost.price : undefined;

  const modalities = isRecord(value.modalities) ? value.modalities : {};
  const inputModalities = Array.isArray(modalities.input) ? modalities.input : [];
  const capabilities = isRecord(value.capabilities) ? value.capabilities : {};
  const tools = isRecord(capabilities.tools) ? capabilities.tools : {};
  const reasoning = isRecord(capabilities.reasoning) ? capabilities.reasoning : {};

  return {
    id,
    contextWindow,
    free: outputPrice === 0,
    api: wire,
    multimodal: inputModalities.some(
      (modality) => typeof modality === "string" && modality.startsWith("image/"),
    ),
    tools: tools.supported === true,
    reasoning: reasoning.supported === true,
    source: "discovered",
  };
}

/** Parse `GET /zen/v1/models` into routable specs. Unknown shapes yield []. */
export function parseOpenCodeZenCatalogResponse(payload: unknown): OpenCodeZenModelSpec[] {
  const raw = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
  const parsed = new Map<string, OpenCodeZenModelSpec>();
  for (const entry of raw) {
    const model = parseModel(entry);
    if (model) parsed.set(model.id, model);
  }
  return [...parsed.values()];
}

/**
 * Drop discovered ids already served by an active Codex or Ollama catalog.
 *
 * Without this, the default provider order (opencode-zen first) would move
 * requests for ids such as `gpt-5.6-sol` or `kimi-k3` to paid Zen as soon as
 * the live catalog starts listing them. When the sibling provider is not
 * active, the Zen copy stays available.
 */
export function excludeModelsOwnedByActiveProviders(
  models: readonly OpenCodeZenModelSpec[],
  context: {
    activeProviders?: readonly string[];
    codexModels?: readonly string[];
    ollamaModels?: readonly string[];
  },
): OpenCodeZenModelSpec[] {
  const active = new Set(context.activeProviders ?? []);
  const owned = new Set<string>();
  if (active.has("openai-codex")) {
    for (const id of context.codexModels ?? []) owned.add(id.toLowerCase());
  }
  if (active.has("ollama")) {
    for (const id of context.ollamaModels ?? []) owned.add(id.toLowerCase());
  }
  if (owned.size === 0) return [...models];
  // Curated ids keep the routing they had before discovery existed.
  return models.filter(
    (model) => model.source === "catalog" || !owned.has(model.id.toLowerCase()),
  );
}
