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
  createGeminiSseResponseFromStream,
  createGeminiSseResponseFromUnary,
} from "./translator.js";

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

export async function forwardAgyRequest(
  account: AccountRuntime,
  body: RequestBody,
  _originalHeaders: Record<string, string>,
  signal?: AbortSignal,
): Promise<ForwardedResponse> {
  const lsManager = getAgyLanguageServerManager();

  return lsManager.withHandle(account, async (handle) => {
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
        return {
          endpoint: handle.baseUrl,
          response: createGeminiSseResponseFromStream(replay(), body.model),
        };
      } catch (err) {
        if (err instanceof AgyRpcError) {
          return {
            endpoint: handle.baseUrl,
            response: mapRpcErrorToResponse(err),
          };
        }
        throw err;
      }
    }

    try {
      const res = await getModelResponse(handle, request, signal);
      return {
        endpoint: handle.baseUrl,
        response: createGeminiSseResponseFromUnary(res, body.model),
      };
    } catch (err) {
      if (err instanceof AgyRpcError) {
        return {
          endpoint: handle.baseUrl,
          response: mapRpcErrorToResponse(err),
        };
      }
      throw err;
    }
  });
}
