// Antigravity.app 2.37.0 resumes a CCPA stream whose candidate ends with
// finishReason CONTINUATION (ccpa.openCCPAContinuationStream): it resends the
// request with the candidate's continuationToken
// (ccpa.cloneCCPARequestWithContinuationToken) and splices the follow-up SSE
// events into the same response.

import type { ForwardedResponse } from "../../proxy.js";
import { logger } from "../../logger.js";

const continuationLogger = logger.child("google-continuation");

/** Upper bound on follow-up legs per client request. */
export const MAX_CONTINUATION_LEGS = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildContinuationEnvelope(
  envelope: Record<string, unknown>,
  continuationToken: string,
): Record<string, unknown> {
  const request = isRecord(envelope.request) ? { ...envelope.request } : {};
  request.continuationToken = continuationToken;
  return { ...envelope, request };
}

/**
 * Removes the CONTINUATION finish reason and token from one SSE event payload.
 * Returns the token when the event ends a leg, otherwise null.
 */
export function stripContinuationMarker(
  parsed: Record<string, unknown>,
): string | null {
  const response = isRecord(parsed.response) ? parsed.response : parsed;
  if (!Array.isArray(response.candidates)) return null;
  let token: string | null = null;
  for (const candidate of response.candidates) {
    if (!isRecord(candidate)) continue;
    if (candidate.finishReason === "CONTINUATION" && typeof candidate.continuationToken === "string" && candidate.continuationToken) {
      token = candidate.continuationToken;
      delete candidate.finishReason;
      delete candidate.continuationToken;
    }
  }
  return token;
}

const CONTINUATION_HINT = "CONTINUATION";

function rewriteEvent(event: string): { text: string; token: string | null } {
  if (!event.includes(CONTINUATION_HINT)) return { text: event, token: null };
  const lines = event.split("\n");
  const dataIndex = lines.findIndex((line) => line.startsWith("data:"));
  if (dataIndex === -1) return { text: event, token: null };
  const dataLines = lines.filter((line) => line.startsWith("data:"));
  try {
    const parsed: unknown = JSON.parse(dataLines.map((l) => l.slice(5).trimStart()).join("\n"));
    if (!isRecord(parsed)) return { text: event, token: null };
    const token = stripContinuationMarker(parsed);
    if (!token) return { text: event, token: null };
    const other = lines.filter((line) => !line.startsWith("data:"));
    return { text: [...other, `data: ${JSON.stringify(parsed)}`].join("\n"), token };
  } catch {
    return { text: event, token: null };
  }
}

/**
 * Wraps a successful CCPA SSE response so CONTINUATION legs are fetched and
 * appended transparently. Error responses and non-SSE bodies pass through.
 */
export function withAntigravityContinuation(
  first: ForwardedResponse,
  envelope: Record<string, unknown>,
  sendContinuation: (body: Record<string, unknown>) => Promise<ForwardedResponse>,
  maxLegs: number = MAX_CONTINUATION_LEGS,
): ForwardedResponse {
  const { response } = first;
  if (!response.ok || !response.body) return first;
  // Only CCPA's SSE stream can carry CONTINUATION; leave other bodies intact.
  if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
    return first;
  }

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let current: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  let buffer = "";
  let pendingToken: string | null = null;
  let legs = 0;

  /** Enqueues every complete event; returns how many were enqueued. */
  const drainEvents = (controller: ReadableStreamDefaultController<Uint8Array>, final: boolean): number => {
    let enqueued = 0;
    // A trailing "\r" may be the first half of a CRLF split across chunks.
    const keepCr = !final && buffer.endsWith("\r");
    const pending = keepCr ? buffer.slice(0, -1) : buffer;
    buffer = pending.replace(/\r\n?/g, "\n") + (keepCr ? "\r" : "");
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const event = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const { text, token } = rewriteEvent(event);
      if (token) pendingToken = token;
      controller.enqueue(encoder.encode(`${text}\n\n`));
      enqueued += 1;
      boundary = buffer.indexOf("\n\n");
    }
    if (final && buffer.length > 0) {
      const { text, token } = rewriteEvent(buffer);
      if (token) pendingToken = token;
      // Terminate the event so a follow-up leg never merges into it.
      controller.enqueue(encoder.encode(`${text}\n\n`));
      enqueued += 1;
      buffer = "";
    }
    return enqueued;
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const step = await current.read();
          if (!step.done) {
            buffer += decoder.decode(step.value, { stream: true });
            // pull() is not called again until something is enqueued, so keep
            // reading while the chunk only carried part of an event.
            if (drainEvents(controller, false) > 0) return;
            continue;
          }
          buffer += decoder.decode();
          drainEvents(controller, true);
          const token = pendingToken;
          pendingToken = null;
          if (!token || legs >= maxLegs) {
            if (token) {
              continuationLogger.warn(`Stopped after ${legs} continuation legs; returning the partial response`);
            }
            controller.close();
            return;
          }
          legs += 1;
          const next = await sendContinuation(buildContinuationEnvelope(envelope, token));
          if (!next.response.ok || !next.response.body) {
            continuationLogger.warn(`Continuation leg ${legs} failed with HTTP ${next.response.status}; returning the partial response`);
            await next.response.body?.cancel().catch(() => undefined);
            controller.close();
            return;
          }
          current = next.response.body.getReader();
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      await current.cancel(reason).catch(() => undefined);
    },
  });

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return {
    endpoint: first.endpoint,
    response: new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  };
}
