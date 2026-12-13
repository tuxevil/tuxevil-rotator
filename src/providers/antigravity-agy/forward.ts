// Request forwarding for `antigravity-agy`: routes inference calls through
// Antigravity.app's official `language_server` via Connect-RPC
// (`StreamModelResponse` for pure text/thinking streams, `GetModelResponse` when
// tools or tool messages are present), returning Gemini-native SSE Responses.

import { getAccountIdentity } from "../../account-identity.js";
import { isRequestPayloadLimitError } from "../../rate-limit-parser.js";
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
  isAgyAuthExpiredError,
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
 * while slow thinking generations (>1.5s) start SSE keepalives before proxy timeouts.
 *
 * Tradeoff: an RPC error that only arrives after the grace window is delivered
 * as a stream error (HTTP 200 already flushed), not its exact Connect status.
 * 1.5s keeps the common cases exact — the local `language_server` validates
 * quickly and worker spawn happens before the RPC starts — while still beating
 * the ~5s first-byte timeouts observed from downstream clients.
 */
export const AGY_UNARY_PREHEADER_GRACE_MS = 1_500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeErrorDetail(detail: unknown): Record<string, unknown> | null {
  if (!isRecord(detail)) return null;
  if (typeof detail["@type"] === "string") {
    return detail;
  }
  // Connect-RPC details wrap protobuf Any messages as `{ type, value, debug }`.
  if (isRecord(detail.debug)) {
    const debug = detail.debug;
    if (typeof debug["@type"] === "string") {
      return debug;
    }
    if (typeof detail.type === "string" && detail.type.trim()) {
      const normalizedType = detail.type.includes("/")
        ? detail.type
        : `type.googleapis.com/${detail.type}`;
      return { "@type": normalizedType, ...debug };
    }
    return debug;
  }
  return detail;
}

function extractRpcErrorDetails(rawBody: string): Record<string, unknown>[] {
  const trimmed = rawBody.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const details: Record<string, unknown>[] = [];
  for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isRecord(entry)) continue;
    const errorObj = isRecord(entry.error) ? entry.error : entry;
    if (!Array.isArray(errorObj.details)) continue;
    for (const rawDetail of errorObj.details) {
      const normalized = normalizeErrorDetail(rawDetail);
      if (normalized) details.push(normalized);
    }
  }
  return details;
}

export function mapRpcErrorToResponse(err: AgyRpcError): Response {
  const authExpired = isAgyAuthExpiredError(err.message, err.connectCode);
  const payloadLimit =
    !authExpired &&
    err.connectCode === "resource_exhausted" &&
    isRequestPayloadLimitError(err.message);
  const httpStatus = authExpired ? 401 : payloadLimit ? 400 : err.httpStatus;
  const statusLabel = authExpired
    ? "UNAUTHENTICATED"
    : payloadLimit
      ? "INVALID_ARGUMENT"
      : err.connectCode.toUpperCase();
  const details = extractRpcErrorDetails(err.rawBody);
  const body = JSON.stringify({
    error: {
      code: httpStatus,
      message: err.message,
      status: statusLabel,
      ...(details.length > 0 ? { details } : {}),
    },
  });
  return new Response(body, {
    status: httpStatus,
    headers: {
      "content-type": "application/json",
    },
  });
}

function createLinkedAbortController(parent?: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  if (!parent) {
    return { controller, cleanup: () => {} };
  }
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, cleanup: () => {} };
  }
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup: () => parent.removeEventListener("abort", onAbort),
  };
}

export async function forwardUnaryWithPreheaderGrace(params: {
  rpcPromise: Promise<import("./ls-client.js").LsGetModelResponseResponse>;
  endpoint: string;
  model: string;
  graceMs?: number;
  onCancel?: () => void;
  onSettled?: () => void;
  onRpcError?: (err: unknown) => void;
}): Promise<{ result: ForwardedResponse; completed: Promise<void> }> {
  const { rpcPromise, endpoint, model, onCancel, onSettled, onRpcError } = params;
  const graceMs = Math.max(0, params.graceMs ?? AGY_UNARY_PREHEADER_GRACE_MS);

  type RaceOutcome =
    | { kind: "ok"; res: import("./ls-client.js").LsGetModelResponseResponse }
    | { kind: "err"; err: unknown }
    | { kind: "pending" };

  // Prevent unhandled rejections if the RPC settles after the grace timer wins,
  // and capture mapped HTTP errors so proxy.ts can still markExhausted / quarantine
  // accounts when a 429 or 403 arrives after the 1.5s pre-header grace window.
  let deferredErrorResponse: Response | null = null;
  void rpcPromise.catch((err) => {
    onRpcError?.(err);
    if (err instanceof AgyRpcError) {
      deferredErrorResponse = mapRpcErrorToResponse(err);
    }
  });

  let timer: ReturnType<typeof setTimeout> | null = null;
  const outcome = await Promise.race<RaceOutcome>([
    rpcPromise.then(
      (res) => ({ kind: "ok", res }),
      (err) => ({ kind: "err", err }),
    ),
    new Promise<RaceOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "pending" }), graceMs);
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (outcome.kind === "ok") {
    onSettled?.();
    return {
      result: {
        endpoint,
        response: createGeminiSseResponseFromUnary(outcome.res, model),
      },
      completed: Promise.resolve(),
    };
  }
  if (outcome.kind === "err") {
    onSettled?.();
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
      response: createDeferredGeminiSseResponseFromUnary(
        rpcPromise,
        model,
        () => {
          onSettled?.();
          resolveCompleted();
        },
        onCancel,
      ),
      getDeferredErrorResponse: () => deferredErrorResponse,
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
    const accountId = getAccountIdentity(account);
    // Hydrate model enum mapping if not yet discovered, or if this account has no ownership list yet.
    if (!agyModelCatalog.hasModel(body.model) || !agyModelCatalog.hasAccountOwnership(accountId)) {
      const modelsRes = await getAvailableModels(handle, false, signal).catch(() => null);
      if (modelsRes) {
        const entries = extractModelsFromGetAvailableModelsResponse(modelsRes);
        if (entries.length > 0) {
          agyModelCatalog.updateModels(entries);
          agyModelCatalog.setAccountModels(accountId, entries);
        }
      }
    }

    const modelEnum = agyModelCatalog.resolveModelEnum(body.model);
    const { request, canStream } = buildGetModelResponseRequest(body, modelEnum);

    if (canStream) {
      const { controller: streamAbort, cleanup: cleanupSignalLink } =
        createLinkedAbortController(signal);
      let iter: AsyncIterator<import("./ls-client.js").LsStreamModelResponseFrame> | null = null;
      try {
        const frames = streamModelResponse(handle, request, streamAbort.signal);
        // Pull the first frame before returning so pre-stream RPC errors
        // (429 / 401 / 403 / 400) surface as HTTP error Responses for rotation.
        iter = frames[Symbol.asyncIterator]();
        const first = await iter.next();
        const activeIter = iter;
        let deferredStreamError: Response | null = null;
        const replay = async function* () {
          try {
            if (!first.done) yield first.value;
            while (true) {
              const next = await activeIter.next();
              if (next.done) break;
              yield next.value;
            }
          } catch (err) {
            if (err instanceof AgyRpcError) {
              if (
                err.connectCode === "deadline_exceeded" ||
                isAgyAuthExpiredError(err.message, err.connectCode)
              ) {
                lsManager.recycleWorkerHandle(handle.accountId, handle, err.message);
              }
              deferredStreamError = mapRpcErrorToResponse(err);
            }
            throw err;
          } finally {
            await activeIter.return?.().catch?.(() => undefined);
          }
        };
        let resolveCompleted!: () => void;
        const completed = new Promise<void>((resolve) => {
          resolveCompleted = resolve;
        });
        return {
          result: {
            endpoint: handle.baseUrl,
            response: createGeminiSseResponseFromStream(
              replay(),
              body.model,
              () => {
                cleanupSignalLink();
                resolveCompleted();
              },
              () => {
                streamAbort.abort();
              },
            ),
            getDeferredErrorResponse: () => deferredStreamError,
          },
          completed,
        };
      } catch (err) {
        streamAbort.abort();
        await iter?.return?.().catch?.(() => undefined);
        cleanupSignalLink();
        if (err instanceof AgyRpcError) {
          if (
            err.connectCode === "deadline_exceeded" ||
            isAgyAuthExpiredError(err.message, err.connectCode)
          ) {
            lsManager.recycleWorkerHandle(handle.accountId, handle, err.message);
          }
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

    const { controller: unaryAbort, cleanup: cleanupUnarySignal } =
      createLinkedAbortController(signal);
    const rpcPromise = getModelResponse(handle, request, unaryAbort.signal);
    return forwardUnaryWithPreheaderGrace({
      rpcPromise,
      endpoint: handle.baseUrl,
      model: body.model,
      onCancel: () => unaryAbort.abort(),
      onSettled: cleanupUnarySignal,
      onRpcError: (err) => {
        if (
          err instanceof AgyRpcError &&
          (err.connectCode === "deadline_exceeded" ||
            isAgyAuthExpiredError(err.message, err.connectCode))
        ) {
          lsManager.recycleWorkerHandle(handle.accountId, handle, err.message);
        }
      },
    });
  });
}
