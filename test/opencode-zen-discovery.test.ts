import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  OPENCODE_ZEN_CATALOG,
  clearDiscoveredOpenCodeZenModels,
  excludeModelsOwnedByActiveProviders,
  getOpenCodeZenContextWindow,
  getOpenCodeZenModels,
  isOpenCodeZenModel,
  isOpenCodeZenResponsesModel,
  parseOpenCodeZenCatalogResponse,
  setDiscoveredOpenCodeZenModels,
} from "../src/providers/opencode-zen/catalog.js";
import { discoverOpenCodeZenModels } from "../src/providers/opencode-zen/discovery.js";

function model(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "chat",
    api: { "chat-completions": {} },
    limit: { context: 200_000 },
    cost: { text: { output: { price: 0 } } },
    capabilities: { tools: { supported: true }, reasoning: { supported: true } },
    modalities: { input: ["text"] },
    ...overrides,
  };
}

const LIVE_CATALOG = {
  object: "list",
  data: [
    model({ id: "big-pickle" }),
    model({ id: "deepseek-v4.1-flash-free" }),
    model({
      id: "gpt-5.6-sol",
      api: { responses: {} },
      limit: { context: 1_050_000 },
      cost: { text: { output: { price: 20 } } },
      modalities: { input: ["text", "image/png"] },
    }),
    model({ id: "claude-opus-5", api: { messages: {} } }),
    model({ id: "gemini-3.8-flash", api: { "generate-content": {} } }),
    { id: "text-embedding-3-small", type: "embedding", api: { embeddings: {} } },
    { id: "gpt-live-1", type: "realtime", api: { live: {} } },
    { id: "jev-1.13", type: "decision", api: { systemone: {} } },
    { id: "bad id with spaces", ...model({}) },
  ],
};

describe("OpenCode Zen dynamic catalog", () => {
  afterEach(() => clearDiscoveredOpenCodeZenModels());

  it("keeps only chat models the forwarder can serve", () => {
    const parsed = parseOpenCodeZenCatalogResponse(LIVE_CATALOG);
    assert.deepEqual(
      parsed.map((spec) => spec.id),
      ["big-pickle", "deepseek-v4.1-flash-free", "gpt-5.6-sol"],
    );
    for (const spec of parsed) assert.equal(spec.source, "discovered");
  });

  it("reads context, price, wire format and capabilities from upstream", () => {
    setDiscoveredOpenCodeZenModels(parseOpenCodeZenCatalogResponse(LIVE_CATALOG));

    const free = getOpenCodeZenModels().find((spec) => spec.id === "deepseek-v4.1-flash-free");
    assert.equal(free?.free, true);
    assert.equal(free?.contextWindow, 200_000);
    assert.equal(free?.api, "chat-completions");
    assert.equal(free?.multimodal, false);

    const paid = getOpenCodeZenModels().find((spec) => spec.id === "gpt-5.6-sol");
    assert.equal(paid?.free, false);
    assert.equal(paid?.contextWindow, 1_050_000);
    assert.equal(paid?.api, "responses");
    assert.equal(paid?.multimodal, true);
    assert.equal(paid?.tools, true);
    assert.equal(paid?.reasoning, true);

    assert.equal(isOpenCodeZenResponsesModel("gpt-5.6-sol"), true);
    assert.equal(isOpenCodeZenResponsesModel("big-pickle"), false);
    assert.equal(getOpenCodeZenContextWindow("gpt-5.6-sol"), 1_050_000);
    // Curated ids keep built-in status even after a metadata refresh.
    assert.equal(getOpenCodeZenModels().find((spec) => spec.id === "big-pickle")?.source, "catalog");
  });

  it("recognises discovered paid ids but not unrelated ids", () => {
    setDiscoveredOpenCodeZenModels(parseOpenCodeZenCatalogResponse(LIVE_CATALOG));
    assert.equal(isOpenCodeZenModel("gpt-5.6-sol"), true);
    assert.equal(isOpenCodeZenModel("claude-opus-5"), false);
    assert.equal(isOpenCodeZenModel("gemini-3.8-flash"), false);
    assert.equal(isOpenCodeZenModel("some-new-model-free"), true);
    assert.equal(isOpenCodeZenModel("gpt-4o"), false);
  });

  it("falls back to the curated catalog when discovery is empty or malformed", () => {
    assert.equal(parseOpenCodeZenCatalogResponse({}).length, 0);
    assert.equal(parseOpenCodeZenCatalogResponse(null).length, 0);
    assert.equal(parseOpenCodeZenCatalogResponse({ data: "nope" }).length, 0);

    setDiscoveredOpenCodeZenModels([]);
    assert.deepEqual(getOpenCodeZenModels(), OPENCODE_ZEN_CATALOG);
    assert.equal(getOpenCodeZenContextWindow("big-pickle"), 128_000);
  });

  it("does not steal ids owned by an active sibling provider", () => {
    const models = parseOpenCodeZenCatalogResponse(LIVE_CATALOG);

    assert.ok(
      excludeModelsOwnedByActiveProviders(models, {
        activeProviders: ["opencode-zen"],
        codexModels: ["gpt-5.6-sol"],
      }).some((spec) => spec.id === "gpt-5.6-sol"),
    );

    assert.ok(
      !excludeModelsOwnedByActiveProviders(models, {
        activeProviders: ["opencode-zen", "openai-codex"],
        codexModels: ["gpt-5.6-sol"],
      }).some((spec) => spec.id === "gpt-5.6-sol"),
    );

    assert.ok(
      !excludeModelsOwnedByActiveProviders(models, {
        activeProviders: ["opencode-zen", "ollama"],
        ollamaModels: ["big-pickle"],
      }).some((spec) => spec.id === "big-pickle"),
    );
  });

  it("queries the public catalog without Authorization even when given an account", async () => {
    const originalFetch = globalThis.fetch;
    let seenHeaders: HeadersInit | undefined;
    globalThis.fetch = (async (_url, init) => {
      seenHeaders = init?.headers;
      return new Response(JSON.stringify(LIVE_CATALOG), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const discovered = await discoverOpenCodeZenModels({
        config: {
          email: "zen@example.com",
          credentials: { "opencode-zen": { apiKey: "sk-zen-secret" } },
        },
      } as never);
      assert.equal(discovered?.length, 3);
      const headers = new Headers(seenHeaders);
      assert.equal(headers.get("authorization"), null);
      assert.ok(getOpenCodeZenModels().some((spec) => spec.id === "gpt-5.6-sol"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
