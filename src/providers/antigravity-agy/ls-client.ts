// Connect-RPC client for Antigravity's local `language_server`.
// Mirrors Antigravity.app's dist/authBootstrap.js and dist/mendelFlagSync.js:
// - Strictly verifies loopback hostname before disabling TLS cert validation
//   for the embedded self-signed cert
// - Sends `x-codeium-csrf-token` and `connect-protocol-version: 1`
// - Supports both unary `application/json` RPCs and server-streaming
//   `application/connect+json` (5-byte envelope framing with optional gzip)

import * as http from "node:http";
import * as https from "node:https";
import { gunzipSync } from "node:zlib";

export interface LsConnectionHandle {
  baseUrl: string;
  csrfToken: string;
}

export class AgyRpcError extends Error {
  readonly connectCode: string;
  readonly httpStatus: number;
  readonly rawBody: string;

  constructor(connectCode: string, message: string, rawBody = "") {
    super(message);
    this.name = "AgyRpcError";
    this.connectCode = connectCode;
    this.httpStatus = connectCodeToHttpStatus(connectCode);
    this.rawBody = rawBody;
  }
}

const AGY_AUTH_EXPIRED_RE =
  /you are not logged into antigravity|error getting token source|not logged in|invalid_grant|token has been expired or revoked|oauth2:\s*cannot fetch token|failed to refresh (?:oauth )?token|re-?authenticate|re-?login required|\bunauthenticated\b/i;

/**
 * Antigravity's `language_server` often wraps revoked/expired Google OAuth
 * credentials (e.g., after a password change) inside a Connect `internal`
 * (HTTP 500) error such as `"error getting token source: You are not logged
 * into Antigravity."` rather than `unauthenticated` (401).
 */
export function isAgyAuthExpiredError(
  message: string | undefined | null,
  connectCode?: string,
): boolean {
  if (connectCode?.trim().toLowerCase() === "unauthenticated") return true;
  if (!message) return false;
  return AGY_AUTH_EXPIRED_RE.test(message);
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function connectCodeToHttpStatus(code: string): number {
  switch (code) {
    case "invalid_argument":
    case "failed_precondition":
    case "out_of_range":
      return 400;
    case "unauthenticated":
      return 401;
    case "permission_denied":
      return 403;
    case "not_found":
    case "unimplemented":
      return 404;
    case "already_exists":
    case "aborted":
      return 409;
    case "resource_exhausted":
      return 429;
    case "canceled":
      return 499;
    case "unavailable":
    case "deadline_exceeded":
      return 503;
    default:
      return 500;
  }
}

function httpStatusToConnectCode(status: number): string {
  switch (status) {
    case 400:
      return "invalid_argument";
    case 401:
      return "unauthenticated";
    case 403:
      return "permission_denied";
    case 404:
      return "not_found";
    case 409:
      return "aborted";
    case 429:
      return "resource_exhausted";
    case 499:
      return "canceled";
    case 503:
    case 504:
      return "unavailable";
    default:
      return "internal";
  }
}

function parseConnectErrorPayload(raw: string, status: number): AgyRpcError {
  try {
    const parsed = JSON.parse(raw) as {
      code?: unknown;
      message?: unknown;
    };
    const code =
      typeof parsed.code === "string" && parsed.code
        ? parsed.code
        : httpStatusToConnectCode(status);
    const message =
      typeof parsed.message === "string" && parsed.message
        ? parsed.message
        : raw || `LanguageServer RPC failed with HTTP ${status}`;
    return new AgyRpcError(code, message, raw);
  } catch {
    return new AgyRpcError(
      httpStatusToConnectCode(status),
      raw || `LanguageServer RPC failed with HTTP ${status}`,
      raw,
    );
  }
}

function validateRpcUrl(baseUrl: string, method: string): { url: URL; isHttps: boolean } {
  const url = new URL(`/exa.language_server_pb.LanguageServerService/${method}`, baseUrl);
  const isHttps = url.protocol === "https:";
  const isHttp = url.protocol === "http:";
  if ((!isHttps && !isHttp) || !isLoopbackHostname(url.hostname)) {
    throw new Error(`Refusing non-loopback LanguageServer URL: ${url.toString()}`);
  }
  return { url, isHttps };
}

export async function callUnaryRpc<TReq, TRes>(
  handle: LsConnectionHandle,
  method: string,
  body: TReq,
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<TRes> {
  const { url, isHttps } = validateRpcUrl(handle.baseUrl, method);
  const payload = stringifyWellFormed(body ?? {});
  const timeoutMs = options?.timeoutMs ?? 60_000;

  return new Promise<TRes>((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
      return;
    }

    let settled = false;

    const finish = (err: Error | null, value?: TRes): void => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value as TRes);
    };

    const onAbort = (): void => {
      req.destroy();
      finish(
        options?.signal?.reason instanceof Error
          ? options.signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    };

    const timer = setTimeout(() => {
      req.destroy();
      finish(new AgyRpcError("deadline_exceeded", `LanguageServer RPC ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const requestOptions: https.RequestOptions = {
      method: "POST",
      agent: false,
      ...(isHttps ? { rejectUnauthorized: false } : {}),
      headers: {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        "x-codeium-csrf-token": handle.csrfToken,
        "content-length": Buffer.byteLength(payload, "utf8"),
      },
    };

    const requestFn = isHttps ? https.request : http.request;
    const req = requestFn(url, requestOptions, (res) => {
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      res.on("error", (err) => finish(err));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (status !== 200) {
          finish(parseConnectErrorPayload(raw, status));
          return;
        }
        try {
          resolveUnary();
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
        function resolveUnary(): void {
          const parsed = (raw ? JSON.parse(raw) : {}) as TRes;
          finish(null, parsed);
        }
      });
    });

    req.on("error", (err) => finish(err));
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    req.end(payload, "utf8");
  });
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export function toWellFormedString(value: string): string {
  return value.replace(LONE_SURROGATE, "\ufffd");
}

/** JSON.stringify that replaces lone surrogates (which the LS proto parser rejects) with U+FFFD. */
export function stringifyWellFormed(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "string" ? toWellFormedString(v) : v));
}

export function encodeConnectEnvelope(payload: unknown): Buffer {
  const bodyBytes = Buffer.from(stringifyWellFormed(payload ?? {}), "utf8");
  const frame = Buffer.allocUnsafe(5 + bodyBytes.length);
  frame.writeUInt8(0x00, 0);
  frame.writeUInt32BE(bodyBytes.length, 1);
  bodyBytes.copy(frame, 5);
  return frame;
}

const DEFAULT_AGY_INFERENCE_TIMEOUT_MS = 240_000;

export function getAgyInferenceTimeoutMs(): number {
  const raw = process.env.TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1_000) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_AGY_INFERENCE_TIMEOUT_MS;
}

export async function* callServerStreamRpc<TReq, TFrame>(
  handle: LsConnectionHandle,
  method: string,
  body: TReq,
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): AsyncGenerator<TFrame, void, void> {
  const { url, isHttps } = validateRpcUrl(handle.baseUrl, method);
  const envelope = encodeConnectEnvelope(body);
  const timeoutMs = options?.timeoutMs ?? getAgyInferenceTimeoutMs();

  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
      return;
    }

    let settled = false;

    const finish = (err: Error | null, res?: http.IncomingMessage): void => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res!);
    };

    const onAbort = (): void => {
      req.destroy();
      finish(
        options?.signal?.reason instanceof Error
          ? options.signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    };

    const timer = setTimeout(() => {
      req.destroy();
      finish(new AgyRpcError("deadline_exceeded", `LanguageServer stream ${method} timed out`));
    }, timeoutMs);
    timer.unref?.();

    const requestOptions: https.RequestOptions = {
      method: "POST",
      agent: false,
      ...(isHttps ? { rejectUnauthorized: false } : {}),
      headers: {
        "content-type": "application/connect+json",
        "connect-protocol-version": "1",
        "x-codeium-csrf-token": handle.csrfToken,
        "content-length": envelope.length,
      },
    };

    const requestFn = isHttps ? https.request : http.request;
    const req = requestFn(url, requestOptions, (res) => {
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
        );
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          finish(parseConnectErrorPayload(raw, status));
        });
        res.on("error", (err) => finish(err));
        return;
      }
      finish(null, res);
    });

    req.on("error", (err) => finish(err));
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    req.end(envelope);
  });

  const abortHandler = (): void => {
    response.destroy();
  };
  options?.signal?.addEventListener("abort", abortHandler, { once: true });

  let buffer: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of response) {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);

      while (buffer.length >= 5) {
        const flags = buffer.readUInt8(0);
        const frameLen = buffer.readUInt32BE(1);
        if (buffer.length < 5 + frameLen) break;

        const rawPayload = buffer.subarray(5, 5 + frameLen);
        buffer = buffer.subarray(5 + frameLen);

        const decodedBytes = flags & 0x01 ? gunzipSync(rawPayload) : rawPayload;
        const jsonText = decodedBytes.toString("utf8");

        if (flags & 0x02) {
          // EndStreamResponse frame
          const endFrame = jsonText ? (JSON.parse(jsonText) as { error?: { code?: string; message?: string } }) : {};
          if (endFrame.error) {
            throw new AgyRpcError(
              endFrame.error.code || "internal",
              endFrame.error.message || "LanguageServer stream ended with error",
              jsonText,
            );
          }
          return;
        }

        if (jsonText.trim()) {
          yield JSON.parse(jsonText) as TFrame;
        }
      }
    }
  } finally {
    options?.signal?.removeEventListener("abort", abortHandler);
    response.destroy();
  }
}

// ── Typed LanguageServerService payloads ───────────────────────────────

export interface LsAuthResult {
  hasValidAuth?: boolean;
  uiMessage?: string;
  isGcpTos?: boolean;
  projectId?: string;
  location?: string;
  ineligible?: { reason?: string; message?: string };
  verificationRequired?: { message?: string; verificationUrl?: string };
  tosViolation?: { message?: string };
  generalError?: { message?: string };
  projectRequired?: { message?: string };
  headlessAuthRequired?: { authUrl?: string };
  licenseRequired?: { message?: string };
  authMode?: string;
  licenseType?: string;
  organizationName?: string;
  sessionGeneration?: string | number;
}

export interface LsGetAuthStatusResponse {
  authResult?: LsAuthResult;
}

export interface LsGetUserStatusResponse {
  userStatus?: {
    email?: string;
    name?: string;
    planStatus?: {
      planInfo?: {
        teamsTier?: string;
        planName?: string;
      };
    };
    cascadeModelConfigData?: {
      errorMessage?: string;
    };
  };
}

export interface LsModelOption {
  model?: string | number;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  quotaInfo?: {
    remainingFraction?: number;
    resetTime?: string;
  };
  modelId?: string;
}

export interface LsListAvailableModelsResponse {
  models?: LsModelOption[];
  modelTiers?: {
    flashLiteModels?: LsModelOption[];
    flashModels?: LsModelOption[];
    proModels?: LsModelOption[];
  };
  defaultAgentModelId?: string;
  defaultThreadModelId?: string;
}

export interface LsGetAvailableModelsResponse {
  response?: {
    models?: Record<
      string,
      {
        displayName?: string;
        model?: string | number;
        supportsImages?: boolean;
        quotaInfo?: {
          remainingFraction?: number;
          resetTime?: string;
        };
        maxTokens?: number;
      }
    >;
    defaultTeamConfig?: unknown;
  };
}

export interface LsRetrieveUserQuotaSummaryResponse {
  response?: {
    buckets?: Array<{
      bucketId?: string;
      displayName?: string;
      description?: string;
      window?: string;
      remainingFraction?: number;
      remainingAmount?: string | number;
      disabled?: boolean;
      resetTime?: string;
    }>;
    groups?: Array<{
      displayName?: string;
      description?: string;
      buckets?: Array<{
        bucketId?: string;
        displayName?: string;
        description?: string;
        window?: string;
        remainingFraction?: number;
        remainingAmount?: string | number;
        disabled?: boolean;
        resetTime?: string;
      }>;
    }>;
    description?: string;
    modelAvailabilities?: Record<string, { state?: string; explanation?: string }>;
  };
}

export interface LsGetModelResponseToolCall {
  id?: string;
  name?: string;
  argumentsJson?: string;
  thinkingSignature?: string;
}

export interface LsGetModelResponseMedia {
  mimeType?: string;
  inlineData?: string;
  uri?: string;
}

export interface LsGetModelResponseMessage {
  role:
    | "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER"
    | "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL"
    | "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL";
  text?: string;
  media?: LsGetModelResponseMedia[];
  toolCalls?: LsGetModelResponseToolCall[];
  toolCallId?: string;
  toolResultIsError?: boolean;
  thinking?: string;
  thinkingSignature?: string;
  thinkingRedacted?: boolean;
}

export interface LsGetModelResponseTool {
  name: string;
  description?: string;
  jsonSchemaString?: string;
  responseJsonSchemaString?: string;
}

export interface LsGetModelResponseToolChoice {
  mode?:
    | "GET_MODEL_RESPONSE_TOOL_CHOICE_MODE_NONE"
    | "GET_MODEL_RESPONSE_TOOL_CHOICE_MODE_AUTO"
    | "GET_MODEL_RESPONSE_TOOL_CHOICE_MODE_REQUIRED";
  toolName?: string;
}

export type LsThinkingLevel =
  | "GET_MODEL_RESPONSE_THINKING_LEVEL_UNSPECIFIED"
  | "GET_MODEL_RESPONSE_THINKING_LEVEL_LOW"
  | "GET_MODEL_RESPONSE_THINKING_LEVEL_MEDIUM"
  | "GET_MODEL_RESPONSE_THINKING_LEVEL_HIGH"
  | "GET_MODEL_RESPONSE_THINKING_LEVEL_MINIMAL"
  | "GET_MODEL_RESPONSE_THINKING_LEVEL_XHIGH";

export interface LsGetModelResponseRequest {
  prompt?: string;
  model: string | number;
  media?: LsGetModelResponseMedia[];
  systemPrompt?: string;
  messages?: LsGetModelResponseMessage[];
  tools?: LsGetModelResponseTool[];
  toolChoice?: LsGetModelResponseToolChoice;
  conversationId?: string;
  thinkingLevel?: LsThinkingLevel;
}

export interface LsModelUsageStats {
  model?: string | number;
  inputTokens?: number | string;
  outputTokens?: number | string;
  thinkingOutputTokens?: number | string;
  responseOutputTokens?: number | string;
  cacheWriteTokens?: number | string;
  cacheReadTokens?: number | string;
}

export interface LsGetModelResponseResponse {
  response?: string;
  toolCalls?: LsGetModelResponseToolCall[];
  thinking?: string;
  thinkingSignature?: string;
  thinkingRedacted?: boolean;
  stopReason?: string;
  stopMessage?: string;
  usage?: LsModelUsageStats;
  servedModel?: string | number;
}

export interface LsStreamModelResponseFrame {
  deltaText?: string;
  deltaThinking?: string;
  stopReason?: string;
  stopMessage?: string;
}

export function getAuthStatus(
  handle: LsConnectionHandle,
  signal?: AbortSignal,
): Promise<LsGetAuthStatusResponse> {
  return callUnaryRpc(handle, "GetAuthStatus", {}, { signal, timeoutMs: 15_000 });
}

export function getUserStatus(
  handle: LsConnectionHandle,
  signal?: AbortSignal,
): Promise<LsGetUserStatusResponse> {
  return callUnaryRpc(handle, "GetUserStatus", {}, { signal, timeoutMs: 15_000 });
}

export function listAvailableModels(
  handle: LsConnectionHandle,
  signal?: AbortSignal,
): Promise<LsListAvailableModelsResponse> {
  return callUnaryRpc(handle, "ListAvailableModels", {}, { signal, timeoutMs: 15_000 });
}

export function getAvailableModels(
  handle: LsConnectionHandle,
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<LsGetAvailableModelsResponse> {
  return callUnaryRpc(
    handle,
    "GetAvailableModels",
    { forceRefresh },
    { signal, timeoutMs: 15_000 },
  );
}

export function retrieveUserQuotaSummary(
  handle: LsConnectionHandle,
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<LsRetrieveUserQuotaSummaryResponse> {
  return callUnaryRpc(
    handle,
    "RetrieveUserQuotaSummary",
    { forceRefresh },
    { signal, timeoutMs: 20_000 },
  );
}

export function getModelResponse(
  handle: LsConnectionHandle,
  request: LsGetModelResponseRequest,
  signal?: AbortSignal,
): Promise<LsGetModelResponseResponse> {
  return callUnaryRpc(handle, "GetModelResponse", request, {
    signal,
    timeoutMs: getAgyInferenceTimeoutMs(),
  });
}

export function streamModelResponse(
  handle: LsConnectionHandle,
  request: LsGetModelResponseRequest,
  signal?: AbortSignal,
): AsyncGenerator<LsStreamModelResponseFrame, void, void> {
  return callServerStreamRpc(handle, "StreamModelResponse", request, {
    signal,
    timeoutMs: getAgyInferenceTimeoutMs(),
  });
}
