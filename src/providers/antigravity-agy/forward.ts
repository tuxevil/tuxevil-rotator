// Request forwarding for `antigravity-agy`: routes inference calls through
// Antigravity.app's official `language_server` via Connect-RPC
// (`StreamModelResponse` for pure text/thinking streams, `GetModelResponse` when
// tools or tool messages are present), returning Gemini-native SSE Responses.

import type { ForwardedResponse, RequestBody } from "../../proxy.js";
import type { AccountRuntime } from "../../types.js";
import {
  agyModelCatalog,
  extractModelsFromGetAvailableModelsResponse,
} from "./catalog.js";
import {
  AgyRpcError,
  getAvailableModels,
  getModelResponse,
  streamModelResponse,
} from "./ls-client.js";
import { getAgyLanguageServerManager } from "./ls-manager.js";
import {
  buildGetModelResponseRequest,
  createDeferredGeminiSseResponseFromUnary,
  createGeminiSseResponseFromStream,
  createGeminiSseResponseFromUnary,
} from "./translator.js";

/**
 * Wait briefly before flushing HTTP 200 SSE headers for unary `GetModelResponse`
 * calls so fast validation/quota errors still return their exact pre-header status,
 * while slow thinking generations (>5s) start SSE keepalives before proxy timeouts.
 */
export const AGY_UNARY_PREHEADER_GRACE_MS = 5_000;

function mapRpcErrorToResponse(err: AgyRpcError): Response {
  const body = JSON.stringify({
    error: {
      code: err.httpStatus,
      message: err.message,
      status: err.connectCode.toUpperCase(),
    },
  });
  return new Response(body, {
    status: err.httpStatus,
    headers: {
      "content-type": "application/json",
    },
  });
}

export async function forwardUnaryWithPreheaderGrace(params: {
  rpcPromise: Promise<import("./ls-client.js").LsGetModelResponseResponse>;
  endpoint: string;
  model: string;
  graceMs?: number;
}): Promise<{ result: ForwardedResponse; completed: Promise<void> }> {
  const { rpcPromise, endpoint, model } = params;
  const graceMs = Math.max(0, params.graceMs ?? AGY_UNARY_PREHEADER_GRACE_MS);

  type RaceOutcome =
    | { kind: "ok"; res: import("./ls-client.js").LsGetModelResponseResponse }
    | { kind: "err"; err: unknown }
    | { kind: "pending" };

  // Prevent unhandled rejections if the RPC settles after the grace timer wins.
  void rpcPromise.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | null = null;
  const outcome = await Promise.race<RaceOutcome>([
    rpcPromise.then(
      (res) => ({ kind: "ok", res }),
      (err) => ({ kind: "err", err }),
    ),
    new Promise<RaceOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "pending" }), graceMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (outcome.kind === "ok") {
    return {
      result: {
        endpoint,
        response: createGeminiSseResponseFromUnary(outcome.res, model),
      },
      completed: Promise.resolve(),
    };
  }
  if (outcome.kind === "err") {
    if (outcome.err instanceof AgyRpcError) {
      return {
        result: {
          endpoint,
          response: mapRpcErrorToResponse(outcome.err),
        },
        completed: Promise.resolve(),
      };
    }
    throw outcome.err;
  }

  let resolveCompleted!: () => void;
  const completed = new Promise<void>((resolve) => {
    resolveCompleted = resolve;
  });
  return {
    result: {
      endpoint,
      response: createDeferredGeminiSseResponseFromUnary(rpcPromise, model, resolveCompleted),
    },
    completed,
  };
}

export async function forwardAgyRequest(
  account: AccountRuntime,
  body: RequestBody,
  _originalHeaders: Record<string, string>,
  signal?: AbortSignal,
): Promise<ForwardedResponse> {
  const lsManager = getAgyLanguageServerManager();

  return lsManager.withStreamHandle(account, async (handle) => {
    // Hydrate model enum mapping if not yet discovered.
    if (!agyModelCatalog.hasModel(body.model)) {
      const modelsRes = await getAvailableModels(handle, false, signal).catch(() => null);
      if (modelsRes) {
        const entries = extractModelsFromGetAvailableModelsResponse(modelsRes);
        if (entries.length > 0) {
          agyModelCatalog.updateModels(entries);
        }
      }
    }

    const modelEnum = agyModelCatalog.resolveModelEnum(body.model);
    const { request, canStream } = buildGetModelResponseRequest(body, modelEnum);

    if (canStream) {
      try {
        const frames = streamModelResponse(handle, request, signal);
        // Pull the first frame before returning so pre-stream RPC errors
        // (429 / 401 / 403 / 400) surface as HTTP error Responses for rotation.
        const iter = frames[Symbol.asyncIterator]();
        const first = await iter.next();
        const replay = async function* () {
          if (!first.done) yield first.value;
          while (true) {
            const next = await iter.next();
            if (next.done) break;
            yield next.value;
          }
        };
        let resolveCompleted!: () => void;
        const completed = new Promise<void>((resolve) => {
          resolveCompleted = resolve;
        });
        return {
          result: {
            endpoint: handle.baseUrl,
            response: createGeminiSseResponseFromStream(replay(), body.model, resolveCompleted),
          },
          completed,
        };
      } catch (err) {
        if (err instanceof AgyRpcError) {
          return {
            result: {
              endpoint: handle.baseUrl,
              response: mapRpcErrorToResponse(err),
            },
            completed: Promise.resolve(),
          };
        }
        throw err;
      }
    }

    const rpcPromise = getModelResponse(handle, request, signal);
    return forwardUnaryWithPreheaderGrace({
      rpcPromise,
      endpoint: handle.baseUrl,
      model: body.model,
    });
  });
}
