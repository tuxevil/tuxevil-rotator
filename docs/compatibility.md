# Compatibility Adapters

The proxy exposes three API formats on top of the native Google Antigravity endpoint. The native `/v1internal:streamGenerateContent` route used by Pi remains exclusive to `google-antigravity`. The same three compatibility formats (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`) also serve Antigravity AGY (`antigravity-agy`), Ollama Cloud, OpenCode Zen, and the isolated OpenAI Codex pool; routing is provider-aware and follows `providerOrder` when a model ID is listed by multiple providers.

## Available Models

```bash
curl http://localhost:51200/v1/models
```

| Model | Family | `owned_by` | Notes |
|-------|--------|------------|-------|
| `gemini-3.8-flash-high` | Gemini 3.8 Flash | `google-antigravity` | High reasoning level |
| `gemini-3.8-flash-medium` | Gemini 3.8 Flash | `google-antigravity` | Medium reasoning level |
| `gemini-3.8-flash-low` | Gemini 3.8 Flash | `google-antigravity` | Low reasoning level |
| `gemini-3.7-flash-tiered` | Gemini 3.7 Flash | `google-antigravity` | Adaptive reasoning level |
| `gemini-3.6-flash-high` | Gemini 3.6 Flash | `google-antigravity` | High thinking budget |
| `gemini-3.6-flash-medium` | Gemini 3.6 Flash | `google-antigravity` | Medium thinking budget |
| `gemini-3.6-flash-low` | Gemini 3.6 Flash | `google-antigravity` | Low thinking budget |
| `gemini-3.6-flash-tiered` | Gemini 3.6 Flash | `google-antigravity` | Auto-selects tier based on quota |
| `gemini-3.1-pro-high` | Gemini 3.1 Pro | `google-antigravity` | |
| `gemini-3.1-pro-low` | Gemini 3.1 Pro | `google-antigravity` | |
| `claude-sonnet-4-6` | Claude | `google-antigravity` | Via Antigravity |
| `claude-opus-4-6-thinking` | Claude | `google-antigravity` | Via Antigravity, with thinking |
| `gpt-oss-120b-medium` | GPT-OSS | `google-antigravity` | Via Antigravity |
| `gpt-5.6-terra` | GPT-5.6 | `openai-codex` | Safe base catalog, via Codex OAuth |
| `gpt-5.6-luna` | GPT-5.6 | `openai-codex` | Safe base catalog, via Codex OAuth |
| `gpt-5.6-sol` | GPT-5.6 | `openai-codex` | Reserved for paid Codex plans; upstream may reject on free-tier accounts |
| `gpt-6-astra` | GPT-6 | `openai-codex` | Current GPT-6 model, via Codex OAuth |
| `gpt-6-sol` | GPT-6 | `openai-codex` | Current GPT-6 model, via Codex OAuth |
| `gpt-6-luna` | GPT-6 | `openai-codex` | Current GPT-6 model, via Codex OAuth |
| Discovered from `language_server` `GetAvailableModels` (e.g. `claude-opus-5-5-high`, `claude-sonnet-5-5-high`, `gemini-4-neon-high`, `gemini-4-hydrogen-high`) | Antigravity AGY | `antigravity-agy` | Routed through Antigravity's local `language_server` Connect-RPC (`StreamModelResponse` or unary `GetModelResponse` when tools are present); see [Antigravity AGY integration](integrations/antigravity-agy.md) |
| Discovered from `https://opencode.ai/zen/v1/models` (e.g. `big-pickle`, `deepseek-v4.1-flash-free`, `gpt-5.6-sol`, `kimi-k3`) | OpenCode Zen | `opencode-zen` | Chat models exposed with `chat-completions` or `responses` are discovered at startup, on every quota poll and from the Models page refresh. Free and paid models are listed; the curated free list is only a fallback. Claude (`messages`) and Gemini (`generate-content`) wire formats are not forwarded yet. |
| `gpt-oss:20b`, `gpt-oss:120b`, `gemma4:31b`, `kimi-k3`, `minimax-m3`, `deepseek-v4-pro`, ... | Ollama Cloud | `ollama` | Catalog fetched at startup from `https://ollama.com/api/tags` |

Short aliases (e.g. `gemini-3.6-flash`, `gemini-3.1-pro`, `claude-sonnet`) are also accepted and resolve to sensible defaults. Gemini 3.8 uses the exact `-low`, `-medium`, or `-high` Antigravity model ID.

---

## OpenAI Chat Completions

**Endpoint:** `POST /v1/chat/completions`

```bash
curl http://localhost:51200/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gemini-3.8-flash-high",
    "messages": [{"role": "user", "content": "Say pong"}],
    "stream": false
  }'
```

**Supported features:**
- Text chat (streaming and non-streaming)
- `system`, `user`, `assistant`, `developer`, and `model` roles
- Tool/function calling (`tools`, `tool_choice`)
- Image input (base64 data URL: `image_url.url = data:image/...;base64,...`)
- Image output from Gemini image models, as a markdown data-URI image in `content` (see [Generated images](#generated-images))
- Native reasoning visibility as `reasoning_content` chunks (models with thinking enabled)
- Request normalization (non-array messages, legacy `prompt`/`input` fields, raw native requests)

---

## OpenAI Responses API

**Endpoint:** `POST /v1/responses`

For Codex-style agentic systems that use the OpenAI Responses API. The same
path is used by Antigravity (with `store: false`), Ollama Cloud, and the
isolated OpenAI Codex pool — the proxy picks the pool from the requested model
and never crosses pool boundaries.

```bash
curl http://localhost:51200/v1/responses \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gemini-3.8-flash-high",
    "input": [{"role": "user", "content": [{"type": "input_text", "text": "Say pong"}]}],
    "stream": false
  }'
```

For Codex agents, point the request at a Codex model and the proxy forwards to
`${CODEX_BASE_URL}/responses` with `OpenAI-Beta: responses=v1`:

```bash
curl http://localhost:51200/v1/responses \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gpt-5.6-luna",
    "input": "Reply with one word.",
    "stream": true,
    "store": false
  }'
```

**Supported operations:**
- `POST /v1/responses` — create
- `GET /v1/responses/<id>` — retrieve
- `DELETE /v1/responses/<id>` — delete
- `POST /v1/responses/<id>/cancel` — cancel
- `GET /v1/responses/<id>/input_items` — list input items

**Supported tool types:** `type: "function"` only. Built-in tools (`web_search`, `file_search`, `computer`, `code_interpreter`) are rejected explicitly with a clear error.

**Persistence:** Codex Responses are mirrored to `<configDir>/responses.json`
with atomic writes and a 1.5 s debounce (`responses-store.ts`), so an in-flight
Codex conversation can resume across rotator restarts. Corrupt files are moved
aside to `.corrupt-<ts>.bak` on startup. Antigravity and Ollama Responses
remain in-memory only.

---

## Anthropic Messages API

**Endpoint:** `POST /v1/messages`

```bash
curl http://localhost:51200/v1/messages \
  -H 'Content-Type: application/json' \
  -H 'anthropic-version: 2023-06-01' \
  -d '{
    "model": "claude-sonnet-4-6",
    "system": "Be terse.",
    "messages": [{"role": "user", "content": "Say pong"}],
    "max_tokens": 128,
    "stream": false
  }'
```

**Supported features:**
- Text chat (streaming and non-streaming)
- Tool use (`tool_use` / `tool_result` content block format)
- Parallel tool calls (batched into a single turn, results properly grouped)
- Image input (base64 source: `type=image`, `source.type=base64`)
- Image output from Gemini image models, as a markdown data-URI image in a text block
- Thinking blocks exposed as `thinking_delta` chunks

---

## Generated images

Gemini image models (for example `gemini-3.1-flash-image`) answer with image
parts. The OpenAI Chat, OpenAI Responses and Anthropic Messages adapters have no
image output block, so each generated image is delivered as a markdown image
with a data URI in the text, in both streaming and non-streaming responses:

```markdown
![image](data:image/jpeg;base64,/9j/4AAQ...)
```

Clients that render markdown show the image directly. Interim images the model
produces while thinking are not forwarded.

When the client sends that reply back as assistant history, the proxy turns the
markdown image into an image part again, together with its thought signature
when the proxy still has it cached. The base64 is not counted as text against
the model's context, and the image can be edited in the next turn ("now make it
blue"). Claude models do not accept images in assistant turns, so for them the
image is replaced with an `[image]` placeholder.

The native `generateContent` routes return the image as an `inlineData` part
and preserve literal Markdown in text parts.

Image-generation-only models (`gemini-nano-banana-3`, `imagen-*`, Gemini
`*-image`) reject `maxOutputTokens`/`thinkingConfig` upstream, so the compat
translators detect them (`isImageGenerationModel`), omit both fields, and send
`generationConfig.responseModalities: ["IMAGE"]` by default. A client may
override the modalities via `response_modalities` / `responseModalities`
(`"TEXT"` and/or `"IMAGE"`) on chat requests. Text models are unaffected.

Image models also have their own quota pool (`gemini-image`, shown as
“Gemini Image” in the dashboard): their upstream weekly quota exhaustion
(multi-day `429` retry) cools down only that pool, never the Gemini text
pool, and quota aggregation never lets an exhausted image model drag the
text pool to 0%. Model-scoped summary groups from Google are likewise kept
out of the text pool mapping.

### OpenAI Images endpoint

`POST /v1/images/generations` follows the OpenAI Images API shape:

- Body: `{prompt, model?, n?, size?, response_format?, output_format?}` —
  `prompt` is required; `model` defaults to `gemini-nano-banana-3` and must be
  an image-generation model (`auto` is rejected); `n` is 1–10 (one upstream
  generation per image); only `response_format: "b64_json"` is supported
  (the rotator does not host files, so `"url"` is a `400`); `output_format`
  (`png`/`jpeg`/`jpg`/`webp`) is accepted and validated, but the returned
  bytes are whatever the upstream model emits (JPEG for Nano Banana today).
- Supported `size` values: `auto`, `256x256`, `512x512`, `1024x1024`,
  `1536x1024`, `1024x1536`, `1792x1024`, `1024x1792`. Non-square sizes are
  forwarded as Gemini `imageConfig.aspectRatio` (`3:2`, `2:3`, `16:9`, `9:16`);
  square and `auto` sizes send no `imageConfig`, so the upstream chooses the
  pixel size (1024×1024 for Nano Banana 3 in live tests).
- Response: `{created, data: [{b64_json}], usage}` with token usage summed
  across the `n` generations (plus `size` echoed when a concrete size was
  requested). Errors use the OpenAI shape
  `{error: {message, type, param, code}}`.

The Responses API retains up to 32 MiB of serialized response and conversation
entries. Older entries are evicted as needed. If one entry exceeds the budget,
its response is still returned, but its ID cannot be used to continue the
conversation with `previous_response_id`.

---

## Feature Matrix

| Feature | OpenAI Chat | OpenAI Responses | Anthropic Messages |
|---------|:-----------:|:----------------:|:-----------------:|
| Text chat | ✓ | ✓ | ✓ |
| Streaming | ✓ | ✓ | ✓ |
| Tool/function calling | ✓ | ✓ (function only) | ✓ |
| Image input | ✓ | — | ✓ |
| Image output (Gemini image models) | ✓ | ✓ | ✓ |
| Thinking/reasoning blocks | ✓ | ✓ | ✓ |
| Multi-turn conversations | ✓ | ✓ | ✓ |
| Parallel tool calls | ✓ | ✓ | ✓ |
| System/developer role | ✓ | ✓ | ✓ |

> **Note:** Streaming mode emits one compatible final delta (full buffer passthrough). Native token-by-token passthrough is not yet implemented. See [ROADMAP.md](../ROADMAP.md).
>
> **Codex streaming:** the Codex adapter keeps upstream Responses events intact (one `event: response.*` SSE event per upstream chunk), so streaming is the only path where Codex delivers true incremental output to the client. Chat Completions over Codex still emits the single-buffer passthrough described above.
