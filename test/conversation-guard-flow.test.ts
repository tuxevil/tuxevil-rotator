import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { handleOpenAIChatCompletions } from "../src/compat.js";
import { withRotation } from "../src/proxy.js";
import { ANTIGRAVITY_ENDPOINTS } from "../src/types.js";
import { setAntigravityModelsForTest } from "./fixtures/antigravity-catalog.js";

// Google answers 429 RESOURCE_EXHAUSTED with a one-hour wait, as in production.
const RESOURCE_EXHAUSTED_BODY = JSON.stringify({
	error: {
		code: 429,
		message: "Individual quota reached.",
		status: "RESOURCE_EXHAUSTED",
		details: [
			{
				"@type": "type.googleapis.com/google.rpc.ErrorInfo",
				reason: "QUOTA_EXHAUSTED",
				metadata: { quotaResetDelay: "3600s" },
			},
		],
	},
});

function makeAccount(email: string): any {
	return {
		config: { email, projectId: `project-${email}`, refreshToken: "rt", label: email },
		accessToken: `token-${email}`,
		tokenExpires: Date.now() + 60_000,
		requestsSinceRotation: 0,
		totalRequests: 0,
		cooldownsByModel: {},
		quotaExhaustedAt: 0,
		quota: [],
		lastQuotaPoll: 0,
		lastUsed: 0,
		lastError: null,
		consecutiveErrors: 0,
		disabled: false,
		flagged: false,
		inFlightRequests: 0,
		inFlightByModel: {},
		allowFreshWindowStartsOverride: false,
		dailyRequestCount: 0,
		dailyRequestDay: "2026-12-03",
		healthScore: 1,
		tokenBucket: { tokens: 50, lastRefillAt: Date.now() },
	};
}

// Rotator double with the link state the guard reads and writes.
// `serve` chooses which account the admission hands out for the next request.
function makeRotator(accounts: any[]) {
	const links: Record<string, string> = {};
	const calls = { rotateToNext: 0, finishRequest: 0, admitted: [] as string[] };
	let serve = 0;
	const rotator: any = {
		getActiveAccount: async () => {
			const account = accounts[serve];
			calls.admitted.push(account.config.email);
			return account;
		},
		rotateToNext: async () => {
			calls.rotateToNext++;
			serve = Math.min(serve + 1, accounts.length - 1);
			return accounts[serve] ?? null;
		},
		finishRequest: () => {
			calls.finishRequest++;
		},
		getSafetyJitterMs: () => 0,
		recordUpstreamAttempt: () => {},
		markExhausted: () => {},
		recordProvider429: () => {},
		getRetryAfterMs: () => 0,
		linkConversation: (fingerprint: string, account: string) => {
			links[fingerprint] = account;
		},
		clearConversationLink: (fingerprint: string) => {
			delete links[fingerprint];
		},
		getConversationLink: (fingerprint: string) => links[fingerprint] ?? null,
		getFlagContext: () => ({
			timerType: "5h",
			accountQuotaPercent: 50,
			wasProAccount: true,
			accountRequestsLastHour: 1,
			poolSize: 2,
			poolHealthyCount: 2,
			uptimeSeconds: 600,
		}),
		markFlagged: () => {},
		markProviderInvalid: () => {},
		markError: () => {},
		recordRequest: () => false,
		recordProxyEvent: () => {},
		recordLatency: () => {},
		recordRequestLog: () => {},
		recordTokenUsage: () => {},
		getConfig: () => ({}),
		getGlobalDelayMs: () => 0,
	};
	return {
		rotator,
		calls,
		links,
		serveAccount: (index: number) => {
			serve = index;
		},
	};
}

function listen(server: Server): Promise<number> {
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
	});
}

describe("conversation guard in withRotation", () => {
	const savedGuardMode = process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD;
	beforeEach(() => {
		// These cases assert the documented opt-in strict contract.
		process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD = "strict";
	});
	afterEach(() => {
		if (savedGuardMode === undefined) delete process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD;
		else process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD = savedGuardMode;
	});
	const eps = ANTIGRAVITY_ENDPOINTS as unknown as string[];
	const savedEndpoints = [...eps];
	const servers: Server[] = [];
	afterEach(async () => {
		eps.splice(0, eps.length, ...savedEndpoints);
		await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
	});

	async function upstream(status: number, body: string): Promise<void> {
		const server = createServer((req, res) => {
			req.resume();
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(body);
		});
		servers.push(server);
		const port = await listen(server);
		eps.splice(0, eps.length, `http://127.0.0.1:${port}`);
	}

	const body: any = { project: "p", model: "gemini-4-neon-high", request: {} };
	const run = (rotator: any, fingerprint: string | null, onSuccess = async () => "ok") =>
		withRotation(rotator, "gemini-4-neon-high", {}, body, onSuccess, undefined, {
			conversationFingerprint: fingerprint,
		});

	it("answers 409 at once on RESOURCE_EXHAUSTED and does not rotate to another account", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		await upstream(429, RESOURCE_EXHAUSTED_BODY);
		const { rotator, calls, links, serveAccount } = makeRotator([makeAccount("a@example.com"), makeAccount("b@example.com")]);
		serveAccount(0);

		const outcome = await run(rotator, "fp-conv-1");

		assert.equal(outcome.ok, false);
		if (!outcome.ok) {
			assert.equal(outcome.status, 409);
			assert.equal(outcome.errorText, "compact_session_required");
		}
		assert.equal(calls.rotateToNext, 0, "a 429 must not move the conversation to another account");
		assert.equal(links["fp-conv-1"], "a@example.com", "the conversation is linked to the account that served it");
		if (!outcome.ok) {
			assert.equal(outcome.retryAfterMs, undefined, "the 409 must not carry Google's wait; the client compacts at once");
		}
	});

	it("answers 409 without sending when the same conversation is admitted on another account", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		let sent = 0;
		await upstream(200, "{}");
		const { rotator, calls, links, serveAccount } = makeRotator([makeAccount("a@example.com"), makeAccount("b@example.com")]);
		links["fp-conv-2"] = "a@example.com";
		serveAccount(1);

		const outcome = await run(rotator, "fp-conv-2", async () => {
			sent++;
			return "ok";
		});

		assert.equal(outcome.ok, false);
		if (!outcome.ok) assert.equal(outcome.status, 409);
		assert.equal(sent, 0, "the second account must not receive the conversation");
		assert.ok(calls.finishRequest >= 1, "the admitted account is released");
	});

	it("serves the conversation on the account it is linked to", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		await upstream(200, "{}");
		const { rotator, links, serveAccount } = makeRotator([makeAccount("a@example.com"), makeAccount("b@example.com")]);
		links["fp-conv-3"] = "a@example.com";
		serveAccount(0);

		const outcome = await run(rotator, "fp-conv-3");

		assert.equal(outcome.ok, true);
	});

	it("lets a compacted conversation (new fingerprint) use another account", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		await upstream(200, "{}");
		const { rotator, links, serveAccount } = makeRotator([makeAccount("a@example.com"), makeAccount("b@example.com")]);
		links["fp-original"] = "a@example.com";
		serveAccount(1);

		const outcome = await run(rotator, "fp-compacted");

		assert.equal(outcome.ok, true, "a new fingerprint has no link and is admitted");
	});

	it("keeps the conversation on its account on MODEL_CAPACITY_EXHAUSTED", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		await upstream(
			503,
			JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", message: "No capacity available for model", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "MODEL_CAPACITY_EXHAUSTED" }] } }),
		);
		const { rotator, calls, links, serveAccount } = makeRotator([makeAccount("a@example.com"), makeAccount("b@example.com")]);
		serveAccount(0);

		const outcome = await run(rotator, "fp-capacity");

		assert.equal(outcome.ok, false);
		assert.equal(calls.rotateToNext, 0, "capacity errors must not replay the history on another account");
		assert.equal(links["fp-capacity"], "a@example.com");
	});

	it("keeps the old path for requests without a fingerprint", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		await upstream(429, RESOURCE_EXHAUSTED_BODY);
		const { rotator, calls, serveAccount } = makeRotator([makeAccount("a@example.com"), makeAccount("b@example.com")]);
		serveAccount(0);

		const outcome = await run(rotator, null);

		assert.equal(outcome.ok, false);
		if (!outcome.ok) assert.notEqual(outcome.status, 409, "without a fingerprint there is no conversation to compact");
		assert.ok(calls.rotateToNext >= 1, "requests without a fingerprint still rotate as before");
	});
});

describe("conversation guard advisory and off modes", () => {
	const savedGuardMode = process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD;
	const eps = ANTIGRAVITY_ENDPOINTS as unknown as string[];
	const savedEndpoints = [...eps];
	const servers: Server[] = [];
	beforeEach(() => {
		delete process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD;
	});
	afterEach(async () => {
		if (savedGuardMode === undefined) delete process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD;
		else process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD = savedGuardMode;
		eps.splice(0, eps.length, ...savedEndpoints);
		await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
	});

	const body: any = { project: "p", model: "gemini-4-neon-high", request: {} };
	const run = (rotator: any, fingerprint: string | null, onSuccess = async () => "ok") =>
		withRotation(rotator, "gemini-4-neon-high", {}, body, onSuccess, undefined, {
			conversationFingerprint: fingerprint,
		});

	async function sequenceUpstream(statuses: number[], bodies: string[]): Promise<void> {
		let hit = 0;
		const server = createServer((req, res) => {
			req.resume();
			const index = Math.min(hit++, statuses.length - 1);
			res.writeHead(statuses[index], { "Content-Type": "application/json" });
			res.end(bodies[index]);
		});
		servers.push(server);
		const port = await listen(server);
		eps.splice(0, eps.length, `http://127.0.0.1:${port}`);
	}

	it("rotates on RESOURCE_EXHAUSTED instead of answering 409", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		await sequenceUpstream([429, 200], [RESOURCE_EXHAUSTED_BODY, "{}"]);
		const { rotator, calls, links, serveAccount } = makeRotator([
			makeAccount("a@example.com"),
			makeAccount("b@example.com"),
		]);
		serveAccount(0);

		const outcome = await run(rotator, "fp-advisory-1");

		assert.equal(outcome.ok, true, "advisory mode must keep serving after a quota 429");
		assert.equal(calls.rotateToNext, 1);
		assert.equal(links["fp-advisory-1"], undefined, "advisory mode does not pin on failure");
	});

	it("does not pin a successful turn, so ordinary rotation can move the conversation", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		await sequenceUpstream([200, 200], ["{}", "{}"]);
		const { rotator, links, serveAccount } = makeRotator([
			makeAccount("a@example.com"),
			makeAccount("b@example.com"),
		]);

		serveAccount(0);
		const first = await run(rotator, "fp-advisory-2");
		assert.equal(first.ok, true);
		assert.equal(links["fp-advisory-2"], undefined);

		serveAccount(1);
		const second = await run(rotator, "fp-advisory-2");
		assert.equal(second.ok, true, "the next rotation must not return 409");
	});

	it("ignores an existing link when the guard is off", async () => {
		process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD = "off";
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		await sequenceUpstream([200], ["{}"]);
		const { rotator, links, serveAccount } = makeRotator([
			makeAccount("a@example.com"),
			makeAccount("b@example.com"),
		]);
		links["fp-off"] = "a@example.com";
		serveAccount(1);

		const outcome = await run(rotator, "fp-off");

		assert.equal(outcome.ok, true);
	});
});

const OK_SSE_BODY = `data: ${JSON.stringify({
	response: {
		candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
	},
})}\n\n`;

const IDENTICAL_OPENING_MESSAGES = [
	{ role: "user", content: "u1" },
	{ role: "assistant", content: "a1" },
	{ role: "user", content: "u2" },
	{ role: "assistant", content: "a2" },
	{ role: "user", content: "u3" },
];

const IDENTICAL_TOOLS = [
	{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } },
];

describe("conversation guard across distinct sessions with identical opening turns", () => {
	const savedGuardMode = process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD;
	beforeEach(() => {
		process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD = "strict";
	});
	afterEach(() => {
		if (savedGuardMode === undefined) delete process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD;
		else process.env.TUXEVIL_ROTATOR_CONVERSATION_GUARD = savedGuardMode;
	});
	const eps = ANTIGRAVITY_ENDPOINTS as unknown as string[];
	const savedEndpoints = [...eps];
	const servers: Server[] = [];

	afterEach(async () => {
		eps.splice(0, eps.length, ...savedEndpoints);
		await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
	});

	async function startMockUpstream(handler: () => { status: number; contentType: string; body: string }): Promise<{ hits: () => number }> {
		let count = 0;
		const server = createServer((req, res) => {
			req.resume();
			if (req.url?.includes("writeTrajectoryAcls")) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end("{}");
				return;
			}
			count++;
			const reply = handler();
			res.writeHead(reply.status, { "Content-Type": reply.contentType });
			res.end(reply.body);
		});
		servers.push(server);
		const port = await listen(server);
		eps.splice(0, eps.length, `http://127.0.0.1:${port}`);
		return { hits: () => count };
	}

	async function startCompatServer(rotator: any): Promise<number> {
		const server = createServer((req, res) => {
			void handleOpenAIChatCompletions(req, res, rotator);
		});
		servers.push(server);
		return listen(server);
	}

	it("does not reject a second session with identical opening turns when session identifiers differ", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		let reply = { status: 429, contentType: "application/json", body: RESOURCE_EXHAUSTED_BODY };
		const upstreamState = await startMockUpstream(() => reply);
		const { rotator, serveAccount } = makeRotator([makeAccount("a@example.com"), makeAccount("b@example.com")]);
		const port = await startCompatServer(rotator);

		const postChat = (headers: Record<string, string>, messages = IDENTICAL_OPENING_MESSAGES) =>
			fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...headers },
				body: JSON.stringify({
					model: "gemini-4-neon-high",
					stream: false,
					messages,
					tools: IDENTICAL_TOOLS,
				}),
			});

		// Session 1 hits 429 RESOURCE_EXHAUSTED on account A -> linked to A and returns 409.
		serveAccount(0);
		const first = await postChat({ "X-Session-Id": "session-alpha" });
		assert.equal(first.status, 409);
		const firstBody = await first.json() as { error?: { code?: string } };
		assert.equal(firstBody.error?.code, "compact_session_required");

		// Session 2 has identical opening turns/tools/model but a distinct X-Session-Id -> admitted on account B and succeeds.
		reply = { status: 200, contentType: "text/event-stream", body: OK_SSE_BODY };
		serveAccount(1);
		const second = await postChat({ "X-Session-Id": "session-beta" });
		assert.equal(second.status, 200, "a distinct session must not suffer a false-positive 409");
		const hitsAfterSecond = upstreamState.hits();
		assert.equal(hitsAfterSecond, 2);

		// Session 1 retried uncompacted on account B is still rejected before touching upstream.
		const firstRetry = await postChat({ "X-Session-Id": "session-alpha" });
		assert.equal(firstRetry.status, 409);
		assert.equal(upstreamState.hits(), hitsAfterSecond, "linked session must not be forwarded to account B");

		// Session 1 after compaction (new opening turns, same X-Session-Id) succeeds on account B.
		const compacted = await postChat({ "X-Session-Id": "session-alpha" }, [
			{ role: "user", content: "compacted summary" },
			{ role: "assistant", content: "ok" },
			{ role: "user", content: "continue" },
			{ role: "assistant", content: "continuing" },
		]);
		assert.equal(compacted.status, 200);
	});

	it("documents the fallback collision when caller identity is present but no session identifier is sent", async () => {
		setAntigravityModelsForTest(["gemini-4-neon-high"]);
		let reply = { status: 429, contentType: "application/json", body: RESOURCE_EXHAUSTED_BODY };
		const upstreamState = await startMockUpstream(() => reply);
		const { rotator, serveAccount } = makeRotator([makeAccount("a@example.com"), makeAccount("b@example.com")]);
		const port = await startCompatServer(rotator);

		const postChat = (user: string) =>
			fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "gemini-4-neon-high",
					stream: false,
					messages: IDENTICAL_OPENING_MESSAGES,
					tools: IDENTICAL_TOOLS,
					user,
					metadata: { user_id: user },
				}),
			});

		serveAccount(0);
		const first = await postChat("caller-1");
		assert.equal(first.status, 409);
		assert.equal(upstreamState.hits(), 1);

		// Caller identity is not a session ID: identical opening turns still share the content fallback.
		reply = { status: 200, contentType: "text/event-stream", body: OK_SSE_BODY };
		serveAccount(1);
		const second = await postChat("caller-2");
		assert.equal(second.status, 409);
		const secondBody = await second.json() as { error?: { code?: string } };
		assert.equal(secondBody.error?.code, "compact_session_required");
		assert.equal(upstreamState.hits(), 1, "fallback collision rejects before forwarding to account B");
	});
});
