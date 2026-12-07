// Wire parity with Antigravity.app 2.37.0 (ccpa.BuildRequest, ccpahttp,
// codeassistclient): envelope fields, model renames, enum encoding,
// gzip, CONTINUATION legs and AI_POLICY_REQUIRED handling.

import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, it } from "node:test";
import { forwardRequest } from "../src/providers/google-antigravity/forward.js";
import {
	applyAntigravityTwinPayload,
	computeAntigravitySessionId,
	isAntigravitySessionHash,
	normalizeAntigravityRequestType,
	toAntigravityWireEnvelope,
} from "../src/providers/google-antigravity/twin-payload.js";
import {
	antigravityAiPolicyReason,
	antigravityValidationRequiredReason,
	parseAntigravityAccountSanction,
	parseAntigravityAiPolicyRequired,
	parseAntigravityLocationBlock,
	parseAntigravityValidationRequired,
} from "../src/providers/google-antigravity/account-sanction.js";
import {
	buildContinuationEnvelope,
	stripContinuationMarker,
	withAntigravityContinuation,
} from "../src/providers/google-antigravity/continuation.js";
import { parseGzipRequestMinBytes } from "../src/providers/google-antigravity/aicode-eligibility.js";
import { isGoogleKickstartEnabled } from "../src/providers/google-antigravity/kickstart-policy.js";
import { ANTIGRAVITY_ENDPOINTS, antigravityWireModel, type AccountRuntime } from "../src/types.js";

const endpointOverrides = ANTIGRAVITY_ENDPOINTS as unknown as string[];
const originalEndpoints = [...endpointOverrides];

afterEach(() => {
	endpointOverrides.splice(0, endpointOverrides.length, ...originalEndpoints);
	delete process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_USE_AI_CREDITS;
});

function account(overrides: Partial<AccountRuntime> = {}): AccountRuntime {
	return {
		config: { email: "wire@example.com", refreshToken: "1//r", projectId: "wire-project" },
		accessToken: "token",
		tokenExpires: Date.now() + 3_600_000,
		quota: [],
		cooldownsByModel: {},
		requestCount: 0,
		totalRequests: 0,
		consecutiveErrors: 0,
		inFlightRequests: 0,
		...overrides,
	} as unknown as AccountRuntime;
}

type Captured = { headers: IncomingHttpHeaders; body: Buffer };

async function startServer(
	reply: (captured: Captured, index: number) => { status?: number; body: string },
): Promise<{ server: Server; url: string; captures: Captured[] }> {
	const captures: Captured[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			if (req.url?.includes("writeTrajectoryAcls")) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end("{}");
				return;
			}
			const captured = { headers: req.headers, body: Buffer.concat(chunks) };
			captures.push(captured);
			const out = reply(captured, captures.length - 1);
			res.writeHead(out.status ?? 200, { "Content-Type": "text/event-stream" });
			res.end(out.body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no port");
	return { server, url: `http://127.0.0.1:${address.port}`, captures };
}

async function stop(server: Server): Promise<void> {
	await new Promise<void>((resolve) => server.close(() => resolve()));
}

function sse(response: Record<string, unknown>): string {
	return `data: ${JSON.stringify({ response })}\n\n`;
}

describe("v1internal envelope parity", () => {
	it("keeps requestType inside modelapiccpa's allowlist", () => {
		assert.equal(normalizeAntigravityRequestType("chat"), "chat");
		assert.equal(normalizeAntigravityRequestType("custom_agent"), "custom_agent");
		assert.equal(normalizeAntigravityRequestType("openai-chat"), "agent");
		assert.equal(normalizeAntigravityRequestType(undefined), "agent");
		const out = applyAntigravityTwinPayload({ requestType: "anthropic", request: { contents: [] } });
		assert.equal(out.requestType, "agent");
	});

	it("hashes raw session ids like ccpa.HashSessionID and keeps existing hashes", () => {
		const raw = "3f0b8c2a-1d5e-4b1a-9c7e-2a6f8d9e0b1c";
		const out = applyAntigravityTwinPayload({
			request: { sessionId: raw, contents: [{ role: "user", parts: [{ text: "hi" }] }] },
		});
		const sessionId = (out.request as { sessionId: string }).sessionId;
		assert.equal(sessionId, computeAntigravitySessionId(raw));
		assert.ok(isAntigravitySessionHash(sessionId));

		const again = applyAntigravityTwinPayload({ request: { sessionId, contents: [] } });
		assert.equal((again.request as { sessionId: string }).sessionId, sessionId);
		assert.equal(isAntigravitySessionHash("9223372036854775808"), false);
		assert.equal(isAntigravitySessionHash("-9223372036854775808"), true);
	});

	it("drops serviceAccount and fields outside v1internal.GenerateContentRequest", () => {
		const twin = applyAntigravityTwinPayload({
			project: "p",
			model: "m",
			displayModel: "shown",
			catalogModel: "cat",
			request: { serviceAccount: "sa@x", contents: [] },
		});
		assert.equal("serviceAccount" in (twin.request as Record<string, unknown>), false);
		const wire = toAntigravityWireEnvelope(twin);
		assert.deepEqual(
			Object.keys(wire).sort(),
			["model", "project", "request", "requestId", "requestType", "userAgent"],
		);
	});

	it("sends GOOGLE_ONE_AI credits only when the operator opts in", () => {
		const base = { project: "p", model: "m", request: {}, enabledCreditTypes: ["GOOGLE_ONE_AI"] };
		assert.equal("enabledCreditTypes" in toAntigravityWireEnvelope(base), false);
		process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_USE_AI_CREDITS = "true";
		assert.deepEqual(toAntigravityWireEnvelope(base).enabledCreditTypes, ["GOOGLE_ONE_AI"]);
	});

	it("switches thinkingLevel and tool mode to enum numbers at EXTRA_HIGH and above", () => {
		const low = applyAntigravityTwinPayload({
			request: {
				contents: [],
				generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
				toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
			},
		}).request as any;
		assert.equal(low.generationConfig.thinkingConfig.thinkingLevel, "HIGH");
		assert.equal(low.toolConfig.functionCallingConfig.mode, "VALIDATED");

		const high = applyAntigravityTwinPayload({
			request: {
				contents: [],
				generationConfig: { thinkingConfig: { thinkingLevel: "EXTRA_HIGH" } },
				toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
			},
		}).request as any;
		assert.equal(high.generationConfig.thinkingConfig.thinkingLevel, 5);
		assert.equal(high.toolConfig.functionCallingConfig.mode, 5);
	});
});

describe("model renames from codeassistclient.init", () => {
	it("maps the app's synthetic and dated ids to the served model", () => {
		assert.equal(antigravityWireModel("gemini-flash-worker-agy"), "gemini-4-hydrogen-high");
		assert.equal(antigravityWireModel("gemini-pro-orchestrator"), "gemini-4-carbon-high");
		assert.equal(antigravityWireModel("claude-sonnet-4-5@20250929"), "claude-sonnet-4-5");
		assert.equal(antigravityWireModel("gemini-2.5-pro-windsurf"), "gemini-2.5-pro");
		assert.equal(antigravityWireModel("gemini-4-hydrogen-xhigh"), "gemini-4-hydrogen-xhigh");
	});

	it("puts the served model on the wire for gemini-flash-worker-agy", async () => {
		const { server, url, captures } = await startServer(() => ({ body: sse({ candidates: [] }) }));
		endpointOverrides.splice(0, endpointOverrides.length, url);
		try {
			const res = await forwardRequest(
				account(),
				{ project: "x", model: "gemini-flash-worker-agy", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] } },
				{},
				undefined,
				{ apiRetry: false },
			);
			await res.response.text();
			assert.equal(JSON.parse(captures[0].body.toString()).model, "gemini-4-hydrogen-high");
		} finally {
			await stop(server);
		}
	});
});

describe("403 AI_POLICY_REQUIRED", () => {
	const body = JSON.stringify({
		error: {
			code: 403,
			status: "PERMISSION_DENIED",
			message: "AI policy must be accepted",
			details: [{
				"@type": "type.googleapis.com/google.rpc.ErrorInfo",
				reason: "AI_POLICY_REQUIRED",
				metadata: { pa_id: "pa-123" },
			}],
		},
	});

	it("is recognized and kept apart from ToS sanctions", () => {
		assert.equal(parseAntigravityAiPolicyRequired("google-antigravity", 403, body), "pa-123");
		assert.equal(parseAntigravityAccountSanction("google-antigravity", "generation", 403, body), null);
		assert.equal(parseAntigravityAiPolicyRequired("ollama", 403, body), null);
		assert.equal(parseAntigravityAiPolicyRequired("google-antigravity", 401, body), null);
		assert.match(antigravityAiPolicyReason("pa-123"), /accept the policy/);
	});

	it("returns null for other 403 reasons", () => {
		const other = JSON.stringify({ error: { code: 403, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } });
		assert.equal(parseAntigravityAiPolicyRequired("google-antigravity", 403, other), null);
		assert.equal(parseAntigravityAiPolicyRequired("google-antigravity", 403, "not json"), null);
	});
});

describe("403 VALIDATION_REQUIRED and location blocks", () => {
	const errorInfo = (reason: string, metadata?: Record<string, unknown>) => JSON.stringify({
		error: {
			code: 403,
			status: "PERMISSION_DENIED",
			message: "denied",
			details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, ...(metadata ? { metadata } : {}) }],
		},
	});

	it("extracts an https validation_url and keeps it apart from ToS sanctions", () => {
		const body = errorInfo("VALIDATION_REQUIRED", { validation_url: "https://accounts.google.com/v?a=1" });
		assert.equal(parseAntigravityValidationRequired("google-antigravity", 403, body), "https://accounts.google.com/v?a=1");
		assert.equal(parseAntigravityValidationRequired("google-antigravity", 403, `Forbidden (403): ${body}`), "https://accounts.google.com/v?a=1");
		assert.equal(parseAntigravityAccountSanction("google-antigravity", "generation", 403, body), null);
		assert.equal(parseAntigravityValidationRequired("google-antigravity", 403, errorInfo("VALIDATION_REQUIRED", { validation_url: "javascript:alert(1)" })), "");
		assert.equal(parseAntigravityValidationRequired("google-antigravity", 401, body), null);
		assert.equal(parseAntigravityValidationRequired("ollama", 403, body), null);
		assert.equal(parseAntigravityValidationRequired("google-antigravity", 403, errorInfo("AI_POLICY_REQUIRED")), null);
		assert.match(antigravityValidationRequiredReason(""), /complete verification\.$/);
	});

	it("recognizes LOCATION_NOT_ELIGIBLE, UNSUPPORTED_LOCATION and location messages", () => {
		assert.equal(parseAntigravityLocationBlock("google-antigravity", 403, errorInfo("LOCATION_NOT_ELIGIBLE")), "LOCATION_NOT_ELIGIBLE");
		assert.equal(parseAntigravityLocationBlock("google-antigravity", 403, errorInfo("UNSUPPORTED_LOCATION")), "UNSUPPORTED_LOCATION");
		assert.equal(parseAntigravityLocationBlock("google-antigravity", 403, "User location is not supported for the API use."), "LOCATION_NOT_SUPPORTED");
		assert.equal(parseAntigravityLocationBlock("google-antigravity", 403, errorInfo("VALIDATION_REQUIRED")), null);
		assert.equal(parseAntigravityLocationBlock("google-antigravity", 403, "This service has been disabled in this account for violation of Terms of Service."), null);
		assert.equal(parseAntigravityLocationBlock("google-antigravity", 429, errorInfo("LOCATION_NOT_ELIGIBLE")), null);
	});
});

describe("gzip-request-min-bytes", () => {
	it("parses the flag and treats 0 as disabled", () => {
		assert.equal(parseGzipRequestMinBytes({ flags: [{ name: "gzip-request-min-bytes", stringValue: "0" }] }), 0);
		assert.equal(parseGzipRequestMinBytes({ flags: [{ name: "gzip-request-min-bytes", intValue: 2048 }] }), 2048);
		assert.equal(parseGzipRequestMinBytes({ flags: [] }), 0);
		assert.equal(parseGzipRequestMinBytes({ flags: [{ name: "gzip-request-min-bytes", stringValue: "-1" }] }), null);
		assert.equal(parseGzipRequestMinBytes(null), null);
	});

	it("gzips the body only when the account threshold is positive and reached", async () => {
		const { server, url, captures } = await startServer(() => ({ body: sse({ candidates: [] }) }));
		endpointOverrides.splice(0, endpointOverrides.length, url);
		const request = { project: "x", model: "gemini-3-flash", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] } };
		try {
			const off = await forwardRequest(account(), structuredClone(request), {}, undefined, { apiRetry: false });
			await off.response.text();
			assert.equal(captures[0].headers["content-encoding"], undefined);

			const on = account({
				aicodeEligibility: {
					credentialGeneration: "g",
					checkedAt: Date.now(),
					personalConsumer: true,
					useAicodeMendel: false,
					gzipRequestMinBytes: 10,
				},
			} as Partial<AccountRuntime>);
			const gz = await forwardRequest(on, structuredClone(request), {}, undefined, { apiRetry: false });
			await gz.response.text();
			assert.equal(captures[1].headers["content-encoding"], "gzip");
			const decoded = JSON.parse(gunzipSync(captures[1].body).toString());
			assert.equal(decoded.model, "gemini-3-flash");
		} finally {
			await stop(server);
		}
	});
});

describe("CONTINUATION legs", () => {
	it("builds the follow-up request with the token and keeps the envelope", () => {
		const envelope = { project: "p", model: "m", requestId: "agent/1", request: { contents: [{ role: "user" }] } };
		const next = buildContinuationEnvelope(envelope, "tok-1") as any;
		assert.equal(next.request.continuationToken, "tok-1");
		assert.equal(next.requestId, "agent/1");
		assert.deepEqual(next.request.contents, [{ role: "user" }]);
		assert.equal((envelope.request as any).continuationToken, undefined);
	});

	it("strips the CONTINUATION marker from the last event", () => {
		const event = { response: { candidates: [{ finishReason: "CONTINUATION", continuationToken: "t" }] } };
		assert.equal(stripContinuationMarker(event), "t");
		assert.deepEqual(event.response.candidates[0], {});
		assert.equal(stripContinuationMarker({ response: { candidates: [{ finishReason: "STOP" }] } }), null);
	});

	it("splices continuation legs into one stream", async () => {
		const { server, url, captures } = await startServer((_captured, index) => index === 0
			? { body: sse({ candidates: [{ content: { parts: [{ text: "Hello " }] } }] }) + sse({ candidates: [{ content: { parts: [] }, finishReason: "CONTINUATION", continuationToken: "tok-A" }] }) }
			: { body: sse({ candidates: [{ content: { parts: [{ text: "world" }] }, finishReason: "STOP" }] }) });
		endpointOverrides.splice(0, endpointOverrides.length, url);
		try {
			const res = await forwardRequest(
				account(),
				{ project: "x", model: "gemini-3-flash", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] } },
				{},
				undefined,
				{ apiRetry: false },
			);
			const text = await res.response.text();
			assert.equal(captures.length, 2);
			const second = JSON.parse(captures[1].body.toString());
			assert.equal(second.request.continuationToken, "tok-A");
			assert.match(text, /Hello /);
			assert.match(text, /world/);
			assert.doesNotMatch(text, /CONTINUATION/);
			assert.doesNotMatch(text, /tok-A/);
		} finally {
			await stop(server);
		}
	});

	it("keeps reading when a network chunk ends in the middle of an SSE event", async () => {
		// Regression: production streams hung until the 600s idle timeout when a
		// chunk carried only part of an event, because pull() returned without
		// enqueueing and the stream never asked for more data.
		const encoder = new TextEncoder();
		const event = sse({ candidates: [{ content: { parts: [{ text: "split across chunks" }] }, finishReason: "STOP" }] }).replace(/\n/g, "\r\n");
		const pieces = [event.slice(0, 10), event.slice(10, event.length - 1), event.slice(event.length - 1)];
		let index = 0;
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				await new Promise((resolve) => setTimeout(resolve, 5));
				if (index < pieces.length) controller.enqueue(encoder.encode(pieces[index++]));
				else controller.close();
			},
		});
		const wrapped = withAntigravityContinuation(
			{ endpoint: "test", response: new Response(body, { headers: { "content-type": "text/event-stream" } }) } as any,
			{},
			async () => { throw new Error("no continuation expected"); },
		);
		let timer: NodeJS.Timeout | undefined;
		try {
			const text = await Promise.race([
				wrapped.response.text(),
				new Promise<string>((_, reject) => { timer = setTimeout(() => reject(new Error("stream stalled")), 2000); }),
			]);
			assert.match(text, /split across chunks/);
			assert.equal(text.split("data:").length - 1, 1);
		} finally {
			clearTimeout(timer);
		}
	});
});

describe("Google kickstart policy", () => {
	it("is off unless the operator opts in", () => {
		const prev = process.env.TUXEVIL_ROTATOR_GOOGLE_KICKSTART;
		try {
			delete process.env.TUXEVIL_ROTATOR_GOOGLE_KICKSTART;
			assert.equal(isGoogleKickstartEnabled(), false);
			process.env.TUXEVIL_ROTATOR_GOOGLE_KICKSTART = "true";
			assert.equal(isGoogleKickstartEnabled(), true);
		} finally {
			if (prev === undefined) delete process.env.TUXEVIL_ROTATOR_GOOGLE_KICKSTART;
			else process.env.TUXEVIL_ROTATOR_GOOGLE_KICKSTART = prev;
		}
	});
});

describe("antigravity-agy 403 ToS sanction detection", () => {
	it("recognizes wrapped Connect-RPC PermissionDenied ToS bodies for antigravity-agy", () => {
		const wrapped = JSON.stringify({
			error: {
				code: 403,
				status: "PERMISSION_DENIED",
				message:
					"transport error (PermissionDenied, HTTP 403): This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.",
			},
		});
		assert.deepEqual(parseAntigravityAccountSanction("antigravity-agy", "access-probe", 403, wrapped), {
			operation: "access-probe",
			httpStatus: 403,
			googleStatus: "PERMISSION_DENIED",
		});
		assert.equal(parseAntigravityAccountSanction("ollama", "generation", 403, wrapped), null);
	});
});
