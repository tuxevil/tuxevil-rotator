import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openAIToAntigravityBody, resetResponsesStoreForTests } from "../src/compat.js";
import {
	attachClientAbortController,
	classifyUpstreamResponse,
	forwardRequest,
	providerAdapterForModel,
	startProxy,
	withRotation,
	type RequestBody,
} from "../src/proxy.js";
import {
	ANTIGRAVITY_ENDPOINTS,
	ANTIGRAVITY_BUILD_CL,
	DEFAULT_ANTIGRAVITY_USER_AGENT,
	setEffortRoutingOverride,
	type AccountRuntime,
} from "../src/types.js";
import { stopVersionChecker } from "../src/version-check.js";
import { stopNotificationPoller } from "../src/notification-poller.js";
import type { AccountRotator } from "../src/rotator.js";
import { logger } from "../src/logger.js";
import { OPENCODE_ZEN_RESPONSES_URL } from "../src/providers/opencode-zen/catalog.js";
import { setAntigravityModelsForTest } from "./fixtures/antigravity-catalog.js";
import { BARE_RESOURCE_EXHAUSTED_COOLDOWN_MS } from "../src/rate-limit-parser.js";
import { antigravityAgyAdapter } from "../src/providers/antigravity-agy/index.js";
import { AGY_QUOTA_POOL_GEMINI } from "../src/providers/antigravity-agy/catalog.js";
import { ANTIGRAVITY_AGY_PROVIDER_ID } from "../src/providers/antigravity-agy/identity.js";
import { AgyRpcError } from "../src/providers/antigravity-agy/ls-client.js";

type Capture = {
	url: string;
	headers: IncomingMessage["headers"];
	body: string;
};

const endpointOverrides = ANTIGRAVITY_ENDPOINTS as unknown as string[];
const originalEndpoints = [...endpointOverrides];

beforeEach(() => {
	setAntigravityModelsForTest([
		"claude-sonnet-4-6",
		"gemini-3-flash",
		"gemini-3.1-pro",
		"gemini-3.1-pro-low",
		"gemini-3.1-pro-high",
		"gemini-pro-agent",
		"gemini-3.8-flash-low",
		"gemini-3.8-flash-medium",
		"gemini-3.8-flash-high",
		"gemini-dynamic-preview",
	]);
});

afterEach(() => {
	endpointOverrides.splice(0, endpointOverrides.length, ...originalEndpoints);
});

it("builds the modern quota User-Agent from the configured Antigravity version", () => {
	const expectedOsType = process.platform === "win32" ? "windows" : process.platform;
	const expectedArch = process.arch === "x64" ? "amd64" : process.arch;
	assert.equal(
		DEFAULT_ANTIGRAVITY_USER_AGENT,
		`antigravity/cli/${process.env.TUXEVIL_ROTATOR_AGY_CLI_VERSION || "1.6.4"} (aidev_client; os_type=${expectedOsType}; arch=${expectedArch}; cl=${ANTIGRAVITY_BUILD_CL}; auth_method=consumer)`,
	);
});

async function listenServer(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: ReturnType<typeof createServer>; url: string }> {
	const server = createServer((req, res) => {
		if (req.url?.includes("writeTrajectoryAcls")) {
			req.resume();
			req.on("end", () => {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end("{}");
			});
			return;
		}
		handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Server did not bind to a TCP port");
	}
	return {
		server,
		url: `http://127.0.0.1:${address.port}`,
	};
}

async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		server.close((err) => (err ? reject(err) : resolve()));
	});
}

function createAccount(): AccountRuntime {
	return {
		config: {
			email: "test@example.com",
			projectId: "test-project",
			refreshToken: "refresh-token",
			label: "test-account",
		},
		accessToken: "access-token",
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
		dailyRequestDay: "2026-05-16",
		healthScore: 1,
		tokenBucket: {
			tokens: 50,
			lastRefillAt: Date.now(),
		},
	};
}

function createRotatorStub(account: AccountRuntime): AccountRotator {
	return {
		getActiveAccount: async () => account,
		getRetryAfterMs: () => 0,
		rotateToNext: async () => null,
		finishRequest: () => {},
		getSafetyJitterMs: () => 0,
		recordUpstreamAttempt: () => {},
		markExhausted: () => {},
		recordProvider429: () => {},
		getFlagContext: () => ({
			timerType: "fresh",
			accountQuotaPercent: 0,
			wasProAccount: false,
			accountRequestsLastHour: 0,
			poolSize: 1,
			poolHealthyCount: 1,
			uptimeSeconds: 0,
		}),
		markFlagged: () => {},
		markError: () => {},
		recordRequest: () => false,
		recordProxyEvent: () => {},
		getGlobalDelayMs: () => 0,
	} as unknown as AccountRotator;
}

describe("proxy compat integration", () => {
	it("does not select Codex for a non-Codex model in a contaminated catalog", () => {
		const provider = providerAdapterForModel(
			createAccount(),
			"claude-sonnet-4-6",
			{
				getCodexModels: () => ["claude-sonnet-4-6"],
			} as unknown as AccountRotator,
		);

		assert.notEqual(provider.id, "openai-codex");
	});

	it("selects Codex for an explicitly requested paid-only Codex model", () => {
		const provider = providerAdapterForModel(
			createAccount(),
			"gpt-5.6-sol",
			{
				getCodexModels: () => ["gpt-5.6-terra", "gpt-5.6-luna"],
			} as unknown as AccountRotator,
		);

		assert.equal(provider.id, "openai-codex");
	});

	it("selects Google for Claude when Codex is the primary credential", () => {
		const account = createAccount();
		account.config.credentials = [
			{ provider: "openai-codex", refreshToken: "codex-refresh" },
			{ provider: "google-antigravity", refreshToken: "google-refresh", projectId: "google-project" },
		];

		const provider = providerAdapterForModel(account, "claude-sonnet-4-6");

		assert.equal(provider.id, "google-antigravity");
	});

	it("cascades daily 404 to prod and preserves the compat payload", async () => {
		const capturesDaily: Capture[] = [];
		const capturesProd: Capture[] = [];

		const daily = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				capturesDaily.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }));
			});
		});
		const prod = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				capturesProd.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, daily.url, prod.url);

		const body = openAIToAntigravityBody({
			model: "claude-sonnet-4-6",
			messages: [
				{ role: "system", content: "be terse" },
				{ role: "user", content: "ping" },
			],
		});

		try {
			const outcome = await withRotation(
				createRotatorStub(createAccount()),
				body.model,
				{ "user-agent": "OpenAI/1.0.0" },
				body,
				async () => "unexpected-success",
			);

			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.equal(outcome.status, 404);
				assert.equal(outcome.endpoint, prod.url);
				assert.match(outcome.errorText, /NOT_FOUND/);
			}

			assert.equal(capturesDaily.length, 1);
			assert.equal(capturesProd.length, 1);
			assert.match(capturesDaily[0].url, /v1internal:streamGenerateContent\?alt=sse/);
			assert.match(capturesDaily[0].body, /"systemInstruction"/);
			assert.match(capturesDaily[0].body, /<USER_REQUEST>\\nping\\n<\/USER_REQUEST>/);
			assert.match(capturesDaily[0].body, /"userAgent":"antigravity"/);
			assert.equal(JSON.parse(capturesDaily[0].body).requestedModel, undefined);
			assert.equal(JSON.parse(capturesDaily[0].body).catalogModel, undefined);
			assert.equal(capturesDaily[0].headers.authorization, "Bearer access-token");
			assert.equal(capturesDaily[0].headers["user-agent"], DEFAULT_ANTIGRAVITY_USER_AGENT);
			assert.equal(capturesDaily[0].headers["x-goog-api-client"], undefined);
			assert.equal(capturesDaily[0].headers["client-metadata"], undefined);
			assert.equal(capturesDaily[0].headers["anthropic-beta"], undefined);
		} finally {
			await closeServer(daily.server);
			await closeServer(prod.server);
		}
	});

	it("stops at the daily endpoint when it succeeds", async () => {
		const capturesDaily: Capture[] = [];
		const capturesProd: Capture[] = [];

		const daily = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				capturesDaily.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end('data: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}}\n\n');
			});
		});
		const prod = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				capturesProd.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "should not reach prod" }));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, daily.url, prod.url);

		const account = createAccount();
		const body = openAIToAntigravityBody({
			model: "gemini-3-flash",
			messages: [{ role: "user", content: "ping" }],
		});

		try {
			const forwarded = await forwardRequest(account, {
				...body,
				displayModel: "auto",
				selectionMode: "typesafe",
				selectionConfidence: 0.9,
				selectionReason: "typesafe-selected",
			}, {
				"user-agent": "OpenAI/1.0.0",
				"content-type": "application/json",
				accept: "application/json",
				expect: "100-continue",
			});
			assert.equal(forwarded.endpoint, daily.url);
			assert.doesNotMatch(capturesDaily[0].body, /selectionReason/);
			assert.equal(capturesDaily[0].headers["content-type"], "application/json");
			assert.notEqual(capturesDaily[0].headers["accept"], "text/event-stream");
			assert.notEqual(capturesDaily[0].headers["accept"], "application/json");
			assert.equal(capturesDaily[0].headers["expect"], undefined);

			const outcome = await withRotation(
				createRotatorStub(account),
				body.model,
				{ "user-agent": "OpenAI/1.0.0" },
				body as RequestBody,
				async (response) => response.text(),
			);

			assert.equal(outcome.ok, true);
			if (outcome.ok) {
				assert.equal(outcome.endpoint, daily.url);
				assert.match(outcome.result, /"text":"ok"/);
			}
			assert.equal(capturesDaily.length >= 1, true);
			assert.equal(capturesProd.length, 0);
		} finally {
			await closeServer(daily.server);
			await closeServer(prod.server);
		}
	});

	it("does not expose internal exception details from the compat proxy", async () => {
		const upstream = await listenServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end("data: {}\n\n");
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		try {
			const body = openAIToAntigravityBody({
				model: "gemini-3-flash",
				messages: [{ role: "user", content: "ping" }],
			});
			const outcome = await withRotation(
				createRotatorStub(createAccount()),
				body.model,
				{},
				body,
				async () => {
					throw new Error("internal file path /srv/secrets/config.json");
				},
			);

			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.equal(outcome.errorText, "Upstream request failed");
				assert.doesNotMatch(outcome.errorText, /config\.json/);
			}
		} finally {
			await closeServer(upstream.server);
		}
	});
});

describe("classifyUpstreamResponse", () => {
	const fakeAccount = { config: { email: "a@b.com" } } as unknown as AccountRuntime;
	const fakeModelKey = "fake-model";

	function response(status: number, bodyText = ""): Response {
		return new Response(bodyText, { status, headers: { "content-type": "text/plain" } });
	}

	it("uses the complete Antigravity RESOURCE_EXHAUSTED reset duration", async () => {
		const action = await classifyUpstreamResponse(
			response(429, `{"error":{"status":"RESOURCE_EXHAUSTED","message":"quota exceeded. Resets in 1h20m14s"}}`),
			"https://api.example.com",
			fakeAccount,
			"gemini-3.1-pro",
			fakeModelKey,
			"google-antigravity",
		);
		assert.equal(action.kind, "rate-limited");
		if (action.kind === "rate-limited") {
			assert.equal(action.providerResourceExhausted, true);
			assert.equal(action.cooldownMs, 4_814_000);
			assert.match(action.errorText, /quota exceeded/);
		}
	});

	it("AGY 429 requires a timed Resets in message even when retry hints exist", async () => {
		for (const [message, resetMs] of [
			["Resource has been exhausted (e.g. check quota).", null],
			["Individual quota reached.", null],
			["Please retry in 8s. Resets in soon.", null],
			["Individual quota reached. Resets in 2h59m.", 10_740_000],
		] as const) {
			const action = await classifyUpstreamResponse(
				Response.json({ error: { message, status: "RESOURCE_EXHAUSTED", details: [{ retryDelay: "9s" }] } },
					{ status: 429, headers: { "Retry-After": "10" } }),
				"mock", fakeAccount, "gemini-helium-xhigh", AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(action.kind, "rate-limited");
			assert.equal(action.providerResourceExhausted, resetMs !== null);
			assert.equal(action.transientRateLimit, resetMs === null);
			assert.equal(action.cooldownMs, resetMs ?? 60_000);
		}
	});

	it("uses the 30 minute Antigravity fallback without a parseable reset", async () => {
		const action = await classifyUpstreamResponse(
			response(429, `{"error":{"status":"RESOURCE_EXHAUSTED","message":"quota exceeded"}}`),
			"https://api.example.com",
			fakeAccount,
			"gemini-3.1-pro",
			fakeModelKey,
			"google-antigravity",
		);
		assert.equal(action.kind, "rate-limited");
		if (action.kind === "rate-limited") {
			assert.equal(action.providerResourceExhausted, true);
			assert.equal(action.transientRateLimit, false);
			assert.equal(action.cooldownMs, 1_800_000);
		}
	});

	it("uses a short cooldown for a bare RESOURCE_EXHAUSTED without reset info", async () => {
		const action = await classifyUpstreamResponse(
			response(
				429,
				`{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}`,
			),
			"https://api.example.com",
			fakeAccount,
			"gemini-4-hydrogen-medium",
			fakeModelKey,
			"google-antigravity",
		);
		assert.equal(action.kind, "rate-limited");
		if (action.kind === "rate-limited") {
			assert.equal(action.providerResourceExhausted, true);
			assert.equal(action.transientRateLimit, true);
			assert.equal(action.cooldownMs, BARE_RESOURCE_EXHAUSTED_COOLDOWN_MS);
			assert.ok(action.cooldownMs < 1_800_000);
		}
	});

	it("uses the Codex reset duration from usage_limit_reached", async () => {
		const action = await classifyUpstreamResponse(
			response(429, `{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":2447511}}`),
			"https://api.example.com",
			fakeAccount,
			"gpt-5.6-luna",
			"openai-codex:gpt-5.6-luna",
			"openai-codex",
		);
		assert.equal(action.kind, "rate-limited");
		if (action.kind === "rate-limited") {
			assert.equal(action.providerResourceExhausted, true);
			assert.equal(action.cooldownMs, 2_447_511_000);
		}
	});

	it("keeps RESOURCE_EXHAUSTED reset-duration semantics scoped to Antigravity", async () => {
		const action = await classifyUpstreamResponse(
			response(429, `{"error":{"status":"RESOURCE_EXHAUSTED","message":"Resets in 1h20m14s"}}`),
			"https://api.example.com",
			fakeAccount,
			"gpt-oss:20b",
			"session",
			"ollama",
		);
		assert.equal(action.kind, "rate-limited");
		if (action.kind === "rate-limited") {
			assert.equal(action.cooldownMs, 1_800_000);
		}
	});

	it("classifies plain 429 as rate-limited (not resource-exhausted)", async () => {
		const action = await classifyUpstreamResponse(
			response(429, "rate_limit_exceeded"),
			"https://api.example.com",
			fakeAccount,
			"claude-sonnet",
			fakeModelKey,
		);
		assert.equal(action.kind, "rate-limited");
		if (action.kind === "rate-limited") {
			assert.equal(action.providerResourceExhausted, false);
		}
	});

	it("classifies 401 as flagged-401", async () => {
		const action = await classifyUpstreamResponse(
			response(401, "unauthorized"),
			"https://api.example.com",
			fakeAccount,
			"gemini",
			fakeModelKey,
		);
		assert.equal(action.kind, "flagged-401");
	});

	it("classifies 403 with flag pattern as flagged-403", async () => {
		const action = await classifyUpstreamResponse(
			response(403, "Your account has been suspended for policy violation"),
			"https://api.example.com",
			fakeAccount,
			"gemini",
			fakeModelKey,
		);
		assert.equal(action.kind, "flagged-403");
	});

	it("classifies 403 without flag pattern as forbidden (not flagged)", async () => {
		const action = await classifyUpstreamResponse(
			response(403, "permission denied for this resource"),
			"https://api.example.com",
			fakeAccount,
			"gemini",
			fakeModelKey,
		);
		assert.equal(action.kind, "forbidden");
	});

	it("classifies 404 as not-found", async () => {
		const action = await classifyUpstreamResponse(
			response(404, "not here"),
			"https://api.example.com",
			fakeAccount,
			"gemini",
			fakeModelKey,
		);
		assert.equal(action.kind, "not-found");
	});

	it("classifies 400 as bad-request", async () => {
		const action = await classifyUpstreamResponse(
			response(400, "bad input"),
			"https://api.example.com",
			fakeAccount,
			"gemini",
			fakeModelKey,
		);
		assert.equal(action.kind, "bad-request");
	});

	it("classifies 503 as server-error-503", async () => {
		const action = await classifyUpstreamResponse(
			response(503, "service unavailable"),
			"https://api.example.com",
			fakeAccount,
			"gemini",
			fakeModelKey,
		);
		assert.equal(action.kind, "server-error-503");
	});

	it("classifies other 5xx as rotate-on-5xx", async () => {
		const action = await classifyUpstreamResponse(
			response(502, "bad gateway"),
			"https://api.example.com",
			fakeAccount,
			"gemini",
			fakeModelKey,
		);
		assert.equal(action.kind, "rotate-on-5xx");
		if (action.kind === "rotate-on-5xx") {
			assert.equal(action.httpStatus, 502);
		}
	});

	it("classifies 2xx as success", async () => {
		const action = await classifyUpstreamResponse(
			response(200, "ok"),
			"https://api.example.com",
			fakeAccount,
			"gemini",
			fakeModelKey,
		);
		assert.equal(action.kind, "success");
	});

	it("classifies upstream 499 as non-retryable HTTP_499 without rewriting to 400", async () => {
		const action = await classifyUpstreamResponse(
			response(499, JSON.stringify({ error: { message: "client cancelled" } })),
			"https://api.example.com",
			fakeAccount,
			"gemini",
			fakeModelKey,
		);
		assert.equal(action.kind, "non-retryable-error");
		if (action.kind === "non-retryable-error") {
			assert.equal(action.httpStatus, 499);
			assert.equal(action.reason, "HTTP_499");
		}
	});

	it("classifies request item-limit 429 RESOURCE_EXHAUSTED as bad-request without rate-limiting", async () => {
		const body = JSON.stringify({
			error: {
				code: 429,
				message: "resource_exhausted: messages exceeds maximum of 256 items (error ID: abc123)",
				status: "RESOURCE_EXHAUSTED",
			},
		});
		const action = await classifyUpstreamResponse(
			response(429, body),
			"https://127.0.0.1:12345",
			fakeAccount,
			"gemini-3-flash",
			"agy:gemini",
			"antigravity-agy",
		);
		assert.equal(action.kind, "bad-request");
	});
});

describe("effort-based routing endpoint e2e", () => {
	type Tracking = {
		requestLogs: Array<{ model: string; statusCode: number }>;
		latencies: Array<{ model: string | undefined; totalMs: number }>;
		tokenUsage: Array<{ model: string | undefined; inputTokens: number; outputTokens: number }>;
	};

	function createE2eRotator(
		account: AccountRuntime,
		tracking: Tracking,
		resolveObservedModelKey: (model: string) => string = (model) => model,
	): AccountRotator {
		return {
			getActiveAccount: async () => account,
			getRetryAfterMs: () => 0,
			rotateToNext: async () => null,
			finishRequest: () => {},
			getSafetyJitterMs: () => 0,
			recordUpstreamAttempt: () => {},
			markExhausted: () => {},
			recordProvider429: () => {},
			getFlagContext: () => ({
				timerType: "fresh",
				accountQuotaPercent: 0,
				wasProAccount: false,
				accountRequestsLastHour: 0,
				poolSize: 1,
				poolHealthyCount: 1,
				uptimeSeconds: 0,
			}),
			markFlagged: () => {},
			markError: () => {},
			recordRequest: () => false,
			recordProxyEvent: () => {},
			getGlobalDelayMs: () => 0,
			recordLatency: (model: string | undefined, ttfbMs: number, totalMs: number) => {
				tracking.latencies.push({ model, totalMs });
			},
			recordRequestLog: (entry: { model: string; statusCode: number }) => {
				tracking.requestLogs.push(entry);
			},
			recordTokenUsage: (model: string | undefined, inputTokens: number, outputTokens: number) => {
				tracking.tokenUsage.push({ model, inputTokens, outputTokens });
			},
			resolveQuotaModelKeyForDisplay: (m: string) => m,
			resolveObservedModelKey,
			saveState: () => {},
			getStatus: () => ({ accounts: [] }),
		} as unknown as AccountRotator;
	}

	afterEach(() => {
		setEffortRoutingOverride(null);
		resetResponsesStoreForTests();
		stopVersionChecker();
		stopNotificationPoller();
	});

	for (const scenario of ["no retries", "deferred", "partial output"]) {
		it(`handles an untimed AGY 429 on the same account: ${scenario}`, async (t) => {
			const model = "gemini-helium-xhigh";
			const account = createAccount();
			account.config.provider = ANTIGRAVITY_AGY_PROVIDER_ID;
			account.config.credentials = [{ provider: ANTIGRAVITY_AGY_PROVIDER_ID, refreshToken: "test" }];
			const rotator = createE2eRotator(account, { requestLogs: [], latencies: [], tokenUsage: [] });
			Object.assign(rotator, {
				getConfig: () => ({
					accounts: [account.config], providerOrder: [ANTIGRAVITY_AGY_PROVIDER_ID],
					streamRecoveryMaxRetries: scenario === "no retries" ? 0 : 1,
				}),
				getAgyModels: () => [model],
				hasActiveProvider: (id: string) => id === ANTIGRAVITY_AGY_PROVIDER_ID,
				resolveRequestPoolKey: () => AGY_QUOTA_POOL_GEMINI,
				getConversationLink: () => null,
			});
			const rotate = t.mock.method(rotator, "rotateToNext");
			const exhaust = t.mock.method(rotator, "markExhausted");
			t.mock.method(antigravityAgyAdapter, "ensureValidToken", async () => {});
			const attempts: string[] = [];
			let rejectStream!: () => void;
			const frame = 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"answer"}]}}]}}\n\n';
			t.mock.method(antigravityAgyAdapter, "forwardRequest", async (acc: AccountRuntime) => {
				attempts.push(acc.config.email);
				if (scenario === "no retries") {
					return { endpoint: "mock", response: Response.json({ error: { status: "RESOURCE_EXHAUSTED" } }, { status: 429 }) };
				}
				if (attempts.length > 1) return { endpoint: "mock", response: new Response(frame) };
				const stream = new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(scenario === "partial output" ? frame : ": keepalive\n\n"));
						rejectStream = () => controller.error(new AgyRpcError("resource_exhausted", "Resource has been exhausted"));
					},
				});
				return { endpoint: "mock", response: new Response(stream) };
			});
			const proxy = startProxy(rotator, 0, "127.0.0.1");
			await once(proxy, "listening");
			try {
				const res = await fetch(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1/chat/completions`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ model, stream: scenario !== "no retries", messages: [{ role: "user", content: "ping" }] }),
					signal: AbortSignal.timeout(5000),
				});
				if (scenario === "no retries") {
					assert.equal(res.status, 429);
					assert.equal(res.headers.get("retry-after"), "60");
					assert.doesNotMatch(await res.text(), /all accounts cooling down/i);
				} else {
					assert.equal(res.status, 200);
					const reader = res.body!.getReader();
					const decoder = new TextDecoder();
					let body = "";
					while (!body.includes(scenario === "partial output" ? "answer" : '"role":"assistant"')) {
						const { value, done } = await reader.read();
						assert.equal(done, false);
						body += decoder.decode(value, { stream: true });
					}
					// Keep the HTTP server's own timers on the real clock.
					const schedule = globalThis.setTimeout;
					t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number, ...args: unknown[]) =>
						schedule(fn, ms === 60_000 ? 1 : ms, ...args));
					rejectStream();
					while (true) {
						const { value, done } = await reader.read();
						if (done) break;
						body += decoder.decode(value, { stream: true });
					}
					assert.equal(body.split('"role":"assistant"').length - 1, 1);
					assert.equal(body.split('"answer"').length - 1, 1);
					assert.equal(body.includes('"server_error"'), scenario === "partial output");
					assert.equal(body.split("data: [DONE]").length - 1, 1);
				}
				assert.deepEqual(attempts, Array(scenario === "deferred" ? 2 : 1).fill(account.config.email));
				assert.equal(rotate.mock.callCount(), 0);
				assert.equal(exhaust.mock.callCount(), 0);
			} finally {
				proxy.closeAllConnections?.();
				await closeServer(proxy);
			}
		});
	}

	for (const route of ["/v1/chat/completions", "/v1/responses"] as const) {
		it(`formats untimed AGY 429 consistently on ${route} without claiming all accounts cooling down`, async (t) => {
			const model = "gemini-helium-xhigh";
			const account = createAccount();
			account.config.provider = ANTIGRAVITY_AGY_PROVIDER_ID;
			account.config.credentials = [{ provider: ANTIGRAVITY_AGY_PROVIDER_ID, refreshToken: "test" }];
			const rotator = createE2eRotator(account, { requestLogs: [], latencies: [], tokenUsage: [] });
			Object.assign(rotator, {
				getConfig: () => ({
					accounts: [account.config], providerOrder: [ANTIGRAVITY_AGY_PROVIDER_ID],
					streamRecoveryMaxRetries: 0,
				}),
				getAgyModels: () => [model],
				hasActiveProvider: (id: string) => id === ANTIGRAVITY_AGY_PROVIDER_ID,
				resolveRequestPoolKey: () => AGY_QUOTA_POOL_GEMINI,
				getConversationLink: () => null,
			});
			t.mock.method(antigravityAgyAdapter, "ensureValidToken", async () => {});
			t.mock.method(antigravityAgyAdapter, "forwardRequest", async () => ({
				endpoint: "mock",
				response: Response.json({ error: { status: "RESOURCE_EXHAUSTED" } }, { status: 429 }),
			}));
			const proxy = startProxy(rotator, 0, "127.0.0.1");
			await once(proxy, "listening");
			try {
				const body = route === "/v1/responses"
					? { model, input: "ping", stream: false }
					: { model, messages: [{ role: "user", content: "ping" }], stream: false };
				const res = await fetch(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}${route}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
					signal: AbortSignal.timeout(5000),
				});
				assert.equal(res.status, 429);
				assert.equal(res.headers.get("retry-after"), "60");
				const payload = await res.json() as { error: { type: string; message: string } };
				assert.equal(payload.error.type, "rate_limit_error");
				assert.match(payload.error.message, /Provider temporarily rate limited this request/i);
				assert.doesNotMatch(payload.error.message, /all accounts cooling down/i);
			} finally {
				proxy.closeAllConnections?.();
				await closeServer(proxy);
			}
		});
	}

	it("warns for live Ollama collisions without changing provider precedence", () => {
		const collisions = [
			{
				kind: "alias",
				model: "live-ollama-alias",
				rules: {
					"live-ollama-alias": {
						defaultEffort: "medium",
						targets: { medium: "gemini-3.8-flash-medium" },
					},
				},
			},
			{
				kind: "target",
				model: "live-ollama-target",
				rules: {
					"gemini-3.8-flash": {
						defaultEffort: "medium",
						targets: { medium: "live-ollama-target" },
					},
				},
			},
		] as const;
		const originalLog = logger.log;
		const warnings: string[] = [];
		logger.log = (level, scope, message) => {
			if (level === "warn" && scope === "proxy") warnings.push(String(message));
		};

		try {
			for (const collision of collisions) {
				setEffortRoutingOverride(collision.rules);
				const provider = providerAdapterForModel(
					createAccount(),
					collision.model,
					{ getOllamaModels: () => [collision.model] },
				);

				assert.equal(provider.id, "ollama", `${collision.kind} collision changed provider precedence`);
				assert.ok(
					warnings.some(
						(message) =>
							message.includes(collision.model) &&
							/effort.?routing/i.test(message) &&
							/ollama/i.test(message),
					),
					`missing dynamic Ollama warning for configured ${collision.kind}`,
				);
			}
		} finally {
			logger.log = originalLog;
		}
	});

	it("/v1/chat/completions routes aliases and preserves exact dynamic target identity in accounting", async () => {
		setEffortRoutingOverride({
			"gemini-3.8-flash": {
				defaultEffort: "medium",
				targets: {
					low: "gemini-3.8-flash-low",
					medium: "gemini-3.8-flash-medium",
					high: "gemini-dynamic-preview",
				},
			},
		});

		const upstreamCaptures: Capture[] = [];
		const upstream = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				upstreamCaptures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"pong"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":4}}}',
					"",
				].join("\n"));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(
			createAccount(),
			tracking,
			(model) => model === "gemini-dynamic-preview" ? "Gemini-Dynamic-Preview" : model,
		);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			const highRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "gemini-3.8-flash",
					reasoning_effort: "high",
					messages: [{ role: "user", content: "ping" }],
				}),
			});
			assert.equal(highRes.status, 200);
			assert.equal(highRes.headers.get("x-rotator-model"), "gemini-3.8-flash");
			const highJson = (await highRes.json()) as { model: string };
			assert.equal(highJson.model, "gemini-3.8-flash");

			assert.equal(upstreamCaptures.length, 1);
			const highUpstreamBody = JSON.parse(upstreamCaptures[0].body);
			assert.equal(highUpstreamBody.model, "gemini-dynamic-preview");

			const lowRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "gemini-3.8-flash",
					reasoning_effort: "low",
					messages: [{ role: "user", content: "ping" }],
				}),
			});
			assert.equal(lowRes.status, 200);
			assert.equal(lowRes.headers.get("x-rotator-model"), "gemini-3.8-flash");

			assert.equal(upstreamCaptures.length, 2);
			const lowUpstreamBody = JSON.parse(upstreamCaptures[1].body);
			assert.equal(lowUpstreamBody.model, "gemini-3.8-flash-low");

			const defaultRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "gemini-3.8-flash",
					messages: [{ role: "user", content: "ping" }],
				}),
			});
			assert.equal(defaultRes.status, 200);
			assert.equal(defaultRes.headers.get("x-rotator-model"), "gemini-3.8-flash");

			assert.equal(upstreamCaptures.length, 3);
			const defaultUpstreamBody = JSON.parse(upstreamCaptures[2].body);
			assert.equal(defaultUpstreamBody.model, "gemini-3.8-flash-medium");

			assert.deepEqual(
				tracking.requestLogs.map((e) => e.model),
				["Gemini-Dynamic-Preview", "gemini-3.8-flash-low", "gemini-3.8-flash-medium"],
			);
			assert.deepEqual(
				tracking.latencies.map((e) => e.model),
				["Gemini-Dynamic-Preview", "gemini-3.8-flash-low", "gemini-3.8-flash-medium"],
			);
			assert.deepEqual(
				tracking.tokenUsage.map((e) => e.model),
				["Gemini-Dynamic-Preview", "gemini-3.8-flash-low", "gemini-3.8-flash-medium"],
			);
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("/v1/responses routes reasoning.effort and echoes raw alias", async () => {
		setEffortRoutingOverride({
			"gemini-3.8-flash": {
				defaultEffort: "medium",
				targets: {
					high: "gemini-3.8-flash-high",
				},
			},
		});

		const upstreamCaptures: Capture[] = [];
		const upstream = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				upstreamCaptures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"pong"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3}}}',
					"",
				].join("\n"));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(createAccount(), tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "gemini-3.8-flash",
					reasoning: { effort: "high" },
					input: "ping",
				}),
			});
			assert.equal(res.status, 200);
			const json = (await res.json()) as { model: string };
			assert.equal(json.model, "gemini-3.8-flash");

			assert.equal(upstreamCaptures.length, 1);
			const upstreamBody = JSON.parse(upstreamCaptures[0].body);
			assert.equal(upstreamBody.model, "gemini-3.8-flash-high");
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("/v1/messages bare alias routes to default target", async () => {
		setEffortRoutingOverride({
			"gemini-3.8-flash": {
				defaultEffort: "medium",
				targets: {
					medium: "gemini-3.8-flash-medium",
				},
			},
		});

		const upstreamCaptures: Capture[] = [];
		const upstream = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				upstreamCaptures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"pong"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3}}}',
					"",
				].join("\n"));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(createAccount(), tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "gemini-3.8-flash",
					max_tokens: 100,
					messages: [{ role: "user", content: "ping" }],
				}),
			});
			assert.equal(res.status, 200);
			const json = (await res.json()) as { model: string };
			assert.equal(json.model, "gemini-3.8-flash");

			assert.equal(upstreamCaptures.length, 1);
			const upstreamBody = JSON.parse(upstreamCaptures[0].body);
			assert.equal(upstreamBody.model, "gemini-3.8-flash-medium");
			assert.match(String(upstreamBody.requestId), /^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/\d+$/);
			assert.equal("userPromptId" in upstreamBody, false);
			assert.equal(upstreamBody.userAgent, "antigravity");
			assert.equal(upstreamBody.requestType, "agent");
			assert.match(String(upstreamBody.request?.sessionId), /^-?\d+$/);
			assert.equal(upstreamBody.request?.systemInstruction?.role, "user");
			assert.equal(upstreamBody.request?.contents?.[0]?.parts?.[0]?.text, "<USER_REQUEST>\nping\n</USER_REQUEST>");
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("/v1/messages picks the level from output_config.effort or the thinking budget", async () => {
		setEffortRoutingOverride({
			"gemini-3.8-flash": {
				defaultEffort: "medium",
				targets: {
					low: "gemini-3.8-flash-low",
					medium: "gemini-3.8-flash-medium",
					high: "gemini-3.8-flash-high",
				},
			},
		});

		const upstreamCaptures: Capture[] = [];
		const upstream = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				upstreamCaptures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"pong"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3}}}',
					"",
				].join("\n"));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(createAccount(), tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			const cases: Array<[Record<string, unknown>, string]> = [
				[{ output_config: { effort: "high" } }, "gemini-3.8-flash-high"],
				[{ thinking: { type: "enabled", budget_tokens: 2_000 } }, "gemini-3.8-flash-low"],
				[{ thinking: { type: "enabled", budget_tokens: 20_000 } }, "gemini-3.8-flash-high"],
				[{ thinking: { type: "disabled" } }, "gemini-3.8-flash-low"],
				[{ thinking: { type: "enabled", budget_tokens: 20_000 }, output_config: { effort: "low" } }, "gemini-3.8-flash-low"],
			];
			for (const [extra, expected] of cases) {
				const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						model: "gemini-3.8-flash",
						max_tokens: 100,
						messages: [{ role: "user", content: "ping" }],
						...extra,
					}),
				});
				assert.equal(res.status, 200, JSON.stringify(extra));
				assert.equal(((await res.json()) as { model: string }).model, "gemini-3.8-flash");
				assert.equal(JSON.parse(upstreamCaptures.at(-1)!.body).model, expected, JSON.stringify(extra));
			}
			assert.equal(upstreamCaptures.length, cases.length);
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("streaming echo preserves the alias across Chat, Responses, and Anthropic events", async () => {
		setEffortRoutingOverride({
			"gemini-3.8-flash": {
				defaultEffort: "medium",
				targets: {
					high: "gemini-3.8-flash-high",
					medium: "gemini-3.8-flash-medium",
				},
			},
		});

		const upstreamBodies: Array<Record<string, unknown>> = [];
		const upstream = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				upstreamBodies.push(JSON.parse(body));
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"chunk1"}]}}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3}}}',
					"",
				].join("\n"));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(createAccount(), tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			const surfaces = [
				{
					name: "Chat",
					path: "/v1/chat/completions",
					request: {
						model: "gemini-3.8-flash",
						reasoning_effort: "high",
						stream: true,
						messages: [{ role: "user", content: "ping" }],
					},
					event: /chat\.completion\.chunk/,
					target: "gemini-3.8-flash-high",
				},
				{
					name: "Responses",
					path: "/v1/responses",
					request: {
						model: "gemini-3.8-flash",
						reasoning: { effort: "high" },
						stream: true,
						input: "ping",
					},
					event: /response\.created/,
					target: "gemini-3.8-flash-high",
				},
				{
					name: "Anthropic",
					path: "/v1/messages",
					request: {
						model: "gemini-3.8-flash",
						max_tokens: 100,
						stream: true,
						messages: [{ role: "user", content: "ping" }],
					},
					event: /event: message_start/,
					target: "gemini-3.8-flash-medium",
				},
			] as const;

			for (const [index, surface] of surfaces.entries()) {
				const res = await fetch(`http://127.0.0.1:${port}${surface.path}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(surface.request),
				});
				assert.equal(res.status, 200, `${surface.name} streaming status`);
				assert.equal(res.headers.get("x-rotator-model"), "gemini-3.8-flash");
				const text = await res.text();
				assert.match(text, surface.event);
				assert.ok(
					text.includes('"model":"gemini-3.8-flash"'),
					`${surface.name} event did not echo the raw alias`,
				);
				assert.equal(upstreamBodies[index].model, surface.target);
			}
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("routes Muse Spark through OpenCode Responses for local Responses clients", async () => {
		const account = createAccount();
		account.config.credentials = [
			{ provider: "opencode-zen", apiKey: "zen-secret" },
		];
		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const upstreamBodies: Array<Record<string, unknown>> = [];
		const openCodeSession = "ses_01999abc1234AbCdEfGhIjKlMn";
		const openCodeUserAgent = "opencode/1.18.31 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14";
		const openCodeHeaders = {
			"User-Agent": openCodeUserAgent,
			"x-session-affinity": openCodeSession,
			"X-Session-Id": openCodeSession,
		};
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input, init) => {
			if (String(input) !== OPENCODE_ZEN_RESPONSES_URL) {
				return originalFetch(input, init);
			}
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			upstreamBodies.push(body);
			const headers = new Headers(init?.headers);
			assert.equal(headers.get("x-opencode-session"), openCodeSession);
			assert.equal(headers.get("user-agent"), openCodeUserAgent);
			assert.equal(headers.get("x-opencode-client"), null);
			assert.equal(headers.get("x-opencode-request"), null);
			if (body.stream === true) {
				return new Response([
					"event: response.output_text.delta\n",
					'data: {"type":"response.output_text.delta","delta":"streamed"}\n\n',
					"event: response.completed\n",
					'data: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1}}}\n\n',
				].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
			}
			return new Response(JSON.stringify({
				id: "resp_upstream",
				object: "response",
				status: "completed",
				output: [{ type: "message", content: [{ type: "output_text", text: "non-streamed" }] }],
				output_text: "non-streamed",
				usage: { input_tokens: 3, output_tokens: 2 },
			}), { status: 200, headers: { "content-type": "application/json" } });
		}) as typeof fetch;

		const rotator = createE2eRotator(account, tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;
		try {
			const nonStream = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...openCodeHeaders },
				body: JSON.stringify({
					model: "muse-spark-1.3-contributor-free",
					input: "Hello",
					store: false,
				}),
			});
			assert.equal(nonStream.status, 200);
			const nonStreamJson = await nonStream.json() as {
				object: string;
				output_text: string;
				id: string;
			};
			assert.equal(nonStreamJson.object, "response");
			assert.equal(nonStreamJson.output_text, "non-streamed");
			assert.match(nonStreamJson.id, /^resp_/);

			const stream = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...openCodeHeaders },
				body: JSON.stringify({
					model: "muse-spark-1.3-contributor-free",
					input: "Hello",
					stream: true,
					store: false,
				}),
			});
			assert.equal(stream.status, 200);
			const streamText = await stream.text();
			assert.match(streamText, /response\.created/);
			assert.match(streamText, /response\.output_text\.delta/);
			assert.match(streamText, /"delta":"streamed"/);
			assert.match(streamText, /response\.completed/);
			assert.equal(upstreamBodies.length, 2);
			assert.deepEqual(upstreamBodies.map((body) => body.input), [
				[{ role: "user", content: [{ type: "input_text", text: "Hello" }] }],
				[{ role: "user", content: [{ type: "input_text", text: "Hello" }] }],
			]);
		} finally {
			globalThis.fetch = originalFetch;
			proxy.closeAllConnections?.();
			await closeServer(proxy);
		}
	});

	it("decodes a model listed by Zen and Ollama with the parser of the provider that served it", async () => {
		const account = createAccount();
		account.config.credentials = [{ provider: "ollama", apiKey: "ollama-secret" }];
		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input, init) => {
			if (!String(input).endsWith("/api/chat")) return originalFetch(input, init);
			return new Response(
				`${JSON.stringify({ model: "big-pickle", message: { role: "assistant", content: "from ollama" }, done: true, prompt_eval_count: 3, eval_count: 2 })}\n`,
				{ status: 200, headers: { "content-type": "application/x-ndjson" } },
			);
		}) as typeof fetch;
		const rotator = {
			...createE2eRotator(account, tracking),
			getConfig: () => ({ accounts: [], providerOrder: ["ollama"] }),
			getOllamaModels: () => ["big-pickle"],
			hasActiveProvider: () => true,
		} as unknown as AccountRotator;
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;
		try {
			const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "big-pickle", messages: [{ role: "user", content: "hi" }] }),
			});
			assert.equal(response.status, 200);
			const body = await response.json() as { choices: Array<{ message: { content: string } }> };
			assert.equal(body.choices[0].message.content, "from ollama");
		} finally {
			globalThis.fetch = originalFetch;
			proxy.closeAllConnections?.();
			await closeServer(proxy);
		}
	});

	it("rejects aliases whose upstream model is turned off", async () => {
		setEffortRoutingOverride({
			"fast-pro": { defaultEffort: "low", targets: { low: "gemini-3.1-pro-low", high: "gemini-3.1-pro-high" } },
		});
		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = {
			...createE2eRotator(createAccount(), tracking),
			getConfig: () => ({
				accounts: [],
				disabledModels: ["google-antigravity/gemini-3.1-pro-high", "google-antigravity/gemini-3.8-flash-low"],
			}),
		} as unknown as AccountRotator;
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;
		const chat = (body: Record<string, unknown>) =>
			fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }),
			});
		try {
			// Effort routing resolves fast-pro at high effort to a turned-off target.
			let response = await chat({ model: "fast-pro", reasoning_effort: "high" });
			assert.equal(response.status, 404);
			assert.equal(((await response.json()) as { error: { code: string } }).error.code, "model_not_found");
			// whisper-1 is sent upstream as gemini-3.8-flash-low.
			response = await chat({ model: "whisper-1" });
			assert.equal(response.status, 404);
			// Claude-style requests resolve their level the same way before the switch check.
			const messages = (body: Record<string, unknown>) =>
				fetch(`http://127.0.0.1:${port}/v1/messages`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ max_tokens: 16, messages: [{ role: "user", content: "hi" }], ...body }),
				});
			response = await messages({ model: "fast-pro", output_config: { effort: "high" } });
			assert.equal(response.status, 404);
			assert.equal(((await response.json()) as { error: { type: string } }).error.type, "not_found_error");
			response = await messages({ model: "fast-pro", thinking: { type: "enabled", budget_tokens: 20_000 } });
			assert.equal(response.status, 404);
			assert.equal(tracking.requestLogs.length, 0);
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
		}
	});

	it("rejects a switched-off effort alias with any name as model not found", async () => {
		// "my-model" matches no provider's naming pattern; it is still an Antigravity id.
		setEffortRoutingOverride({
			"my-model": { defaultEffort: "low", targets: { low: "gemini-3.8-flash-low" } },
		});
		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = {
			...createE2eRotator(createAccount(), tracking),
			getConfig: () => ({ accounts: [], disabledModels: ["google-antigravity/my-model"] }),
		} as unknown as AccountRotator;
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;
		const post = (path: string, body: Record<string, unknown>) =>
			fetch(`http://127.0.0.1:${port}${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		try {
			let response = await post("/v1/chat/completions", { model: "my-model", messages: [{ role: "user", content: "hi" }] });
			assert.equal(response.status, 404);
			assert.equal(((await response.json()) as { error: { code: string } }).error.code, "model_not_found");
			response = await post("/v1/responses", { model: "my-model", input: "hi" });
			assert.equal(response.status, 404);
			assert.equal(((await response.json()) as { error: { code: string } }).error.code, "model_not_found");
			response = await post("/v1/messages", { model: "my-model", max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
			assert.equal(response.status, 404);
			assert.equal(((await response.json()) as { error: { type: string } }).error.type, "not_found_error");
			assert.equal(tracking.requestLogs.length, 0);
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
		}
	});

	it("native catalog exposes concrete targets that generateContent forwards unchanged", async () => {
		setEffortRoutingOverride({
			"gemini-3.8-flash": {
				defaultEffort: "medium",
				targets: {
					medium: "gemini-3.8-flash-medium",
				},
			},
		});

		const upstreamCaptures: Capture[] = [];
		const upstream = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				upstreamCaptures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"pong"}]},"finishReason":"STOP"}]}}',
					"",
				].join("\n"));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(createAccount(), tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			const catalogResponse = await fetch(`http://127.0.0.1:${port}/v1beta/models`);
			assert.equal(catalogResponse.status, 200);
			const catalog = await catalogResponse.json();
			assert.ok(Array.isArray(catalog.models));
			assert.ok(!catalog.models.some(
				(model: { name: string }) => model.name === "models/gemini-3.8-flash",
			));
			const target = catalog.models.find(
				(model: { name: string }) => model.name === "models/gemini-3.8-flash-medium",
			);
			assert.ok(target);
			const res = await fetch(
				`http://127.0.0.1:${port}/v1beta/${target.name}:generateContent`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						contents: [{ role: "user", parts: [{ text: "ping" }] }],
					}),
				},
			);
			assert.equal(res.status, 200);

			assert.equal(upstreamCaptures.length, 1);
			const upstreamBody = JSON.parse(upstreamCaptures[0].body);
			assert.equal(upstreamBody.model, "gemini-3.8-flash-medium");
			assert.match(String(upstreamBody.requestId), /^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/\d+$/);
			assert.equal("userPromptId" in upstreamBody, false);
			assert.equal(upstreamBody.userAgent, "antigravity");
			assert.equal(upstreamBody.requestType, "agent");
			assert.match(String(upstreamBody.request?.sessionId), /^-?\d+$/);
			assert.equal(upstreamBody.request?.systemInstruction?.role, "user");
			assert.equal(upstreamBody.request?.contents?.[0]?.parts?.[0]?.text, "<USER_REQUEST>\nping\n</USER_REQUEST>");
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("POST /v1/images/generations returns upstream inlineData as b64_json without token limits", async () => {
		setAntigravityModelsForTest([
			"claude-sonnet-4-6",
			"gemini-3-flash",
			"gemini-3.1-pro",
			"gemini-3.8-flash-high",
			"gemini-nano-banana-3",
		]);

		const upstreamCaptures: Capture[] = [];
		const upstream = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				upstreamCaptures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"inlineData":{"mimeType":"image/jpeg","data":"U2lnbmVkSW1n"},"thoughtSignature":"sig-img"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":7}}}',
					"",
				].join("\n"));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(createAccount(), tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			const res = await fetch(`http://127.0.0.1:${port}/v1/images/generations`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "gemini-nano-banana-3",
					prompt: "draw a red circle",
					n: 2,
				}),
			});
			assert.equal(res.status, 200);
			const payload = await res.json() as {
				created: number;
				data: Array<{ b64_json: string }>;
				usage?: { total_tokens: number; input_tokens: number; output_tokens: number };
			};
			assert.equal(typeof payload.created, "number");
			assert.deepEqual(payload.data, [
				{ b64_json: "U2lnbmVkSW1n" },
				{ b64_json: "U2lnbmVkSW1n" },
			]);
			assert.deepEqual(payload.usage, {
				total_tokens: 36,
				input_tokens: 22,
				output_tokens: 14,
				input_tokens_details: { text_tokens: 22, image_tokens: 0 },
			});

			assert.equal(upstreamCaptures.length, 2);
			const upstreamBody = JSON.parse(upstreamCaptures[0].body);
			assert.equal(upstreamBody.model, "gemini-nano-banana-3");
			assert.deepEqual(upstreamBody.request.generationConfig.responseModalities, ["IMAGE"]);
			assert.equal("maxOutputTokens" in upstreamBody.request.generationConfig, false);
			assert.equal("thinkingConfig" in upstreamBody.request.generationConfig, false);
			assert.match(upstreamBody.request.contents[0].parts[0].text, /draw a red circle/);
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("POST /v1/images/generations validates params before calling upstream", async () => {
		setAntigravityModelsForTest([
			"gemini-3.8-flash",
			"gemini-nano-banana-3",
		]);

		const upstreamCaptures: Capture[] = [];
		const upstream = await listenServer((req, res) => {
			req.resume();
			req.on("end", () => {
				upstreamCaptures.push({ url: req.url || "", headers: req.headers, body: "" });
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "must not be called" }));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(createAccount(), tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		const post = async (body: unknown) => {
			const res = await fetch(`http://127.0.0.1:${port}/v1/images/generations`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			return { status: res.status, payload: await res.json() as { error: { param?: string; code?: string } } };
		};

		try {
			let result = await post({});
			assert.equal(result.status, 400);
			assert.equal(result.payload.error.param, "prompt");

			result = await post({ prompt: "draw a circle", model: "gemini-3.8-flash" });
			assert.equal(result.status, 400);
			assert.equal(result.payload.error.param, "model");
			assert.equal(result.payload.error.code, "model_not_found");

			result = await post({ prompt: "draw a circle", model: "auto" });
			assert.equal(result.status, 400);
			assert.equal(result.payload.error.param, "model");

			result = await post({ prompt: "draw a circle", response_format: "url" });
			assert.equal(result.status, 400);
			assert.equal(result.payload.error.param, "response_format");

			// No model: defaults to gemini-nano-banana-3, so validation reaches `n`.
			result = await post({ prompt: "draw a circle", n: 0 });
			assert.equal(result.status, 400);
			assert.equal(result.payload.error.param, "n");

			result = await post({ prompt: "draw a circle", size: "999x999" });
			assert.equal(result.status, 400);
			assert.equal(result.payload.error.param, "size");

			assert.equal(upstreamCaptures.length, 0);
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("native /v1internal/* does not resolve aliases", async () => {
		setEffortRoutingOverride({
			"gemini-3.8-flash": {
				defaultEffort: "medium",
				targets: {
					medium: "gemini-3.8-flash-medium",
				},
			},
		});

		const upstreamCaptures: Capture[] = [];
		const upstream = await listenServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				upstreamCaptures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"pong"}]},"finishReason":"STOP"}]}}',
					"",
				].join("\n"));
			});
		});

		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(createAccount(), tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			const res = await fetch(
				`http://127.0.0.1:${port}/v1internal:streamGenerateContent?alt=sse`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						project: "test-project",
						model: "gemini-3.8-flash",
						request: { contents: [{ role: "user", parts: [{ text: "ping" }] }] },
					}),
				},
			);
			assert.equal(res.status, 200);

			assert.equal(upstreamCaptures.length, 1);
			const upstreamBody = JSON.parse(upstreamCaptures[0].body);
			assert.equal(upstreamBody.model, "gemini-3.8-flash");
		} finally {
			setEffortRoutingOverride(null);
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("disables Node requestTimeout on startProxy and preserves upstream 499 without marking account error", async () => {
		const upstream = await listenServer((req, res) => {
			req.resume();
			req.on("end", () => {
				res.writeHead(499, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: "Client closed request upstream" } }));
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const markErrors: string[] = [];
		const baseRotator = createE2eRotator(createAccount(), tracking);
		const rotator = Object.assign(baseRotator, {
			markError: (_account: AccountRuntime, message: string) => {
				markErrors.push(message);
			},
		}) as unknown as AccountRotator;

		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			assert.equal(proxy.requestTimeout, 0);

			const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "gemini-3-flash",
					messages: [{ role: "user", content: "ping" }],
				}),
			});
			assert.equal(res.status, 499);
			assert.equal(markErrors.length, 0);
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("attachClientAbortController ignores close after writableEnded and cleans up listeners", () => {
		const req = Object.assign(new EventEmitter(), { aborted: false }) as unknown as IncomingMessage;
		const res = Object.assign(new EventEmitter(), {
			writableEnded: false,
			destroyed: false,
		}) as unknown as ServerResponse;

		const { signal, cleanup } = attachClientAbortController(req, res);
		assert.equal(signal.aborted, false);
		assert.equal(req.listenerCount("aborted"), 1);
		assert.equal(res.listenerCount("close"), 1);
		assert.equal(res.listenerCount("finish"), 1);

		(res as unknown as { writableEnded: boolean }).writableEnded = true;
		res.emit("close");
		assert.equal(signal.aborted, false);
		assert.equal(req.listenerCount("aborted"), 0);
		assert.equal(res.listenerCount("close"), 0);
		assert.equal(res.listenerCount("finish"), 0);
		cleanup();

		const req2 = Object.assign(new EventEmitter(), { aborted: false }) as unknown as IncomingMessage;
		const res2 = Object.assign(new EventEmitter(), {
			writableEnded: false,
			destroyed: false,
		}) as unknown as ServerResponse;
		const second = attachClientAbortController(req2, res2);
		res2.emit("close");
		assert.equal(second.signal.aborted, true);
		assert.equal(req2.listenerCount("aborted"), 0);
		assert.equal(res2.listenerCount("close"), 0);
		assert.equal(res2.listenerCount("finish"), 0);
	});

	it("aborts in-flight /v1/responses streaming upstream cleanly when client disconnects prematurely", async () => {
		let upstreamSawAbort = false;
		let upstreamStarted!: () => void;
		const startedPromise = new Promise<void>((resolve) => {
			upstreamStarted = resolve;
		});
		const upstream = await listenServer((req, res) => {
			req.resume();
			req.on("close", () => {
				if (!res.writableEnded) upstreamSawAbort = true;
			});
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"partial"}]}}]}}\n\n');
			upstreamStarted();
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const rotator = createE2eRotator(createAccount(), tracking);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const port = (proxy.address() as AddressInfo).port;

		try {
			const ac = new AbortController();
			const fetchPromise = fetch(`http://127.0.0.1:${port}/v1/responses`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "gemini-3-flash",
					stream: true,
					input: "ping",
				}),
				signal: ac.signal,
			}).catch((err: unknown) => err);

			await startedPromise;
			ac.abort();
			const err = await fetchPromise;
			assert.ok(err instanceof Error);
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(upstreamSawAbort, true);
		} finally {
			proxy.closeAllConnections?.();
			await closeServer(proxy);
			await closeServer(upstream.server);
		}
	});

	it("withRotation returns status 499 with context and totalMs when signal aborts mid-flight", async () => {
		const upstream = await listenServer((_req, res) => {
			// Hold connection open until client aborts
			res.on("close", () => {});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: Tracking = { requestLogs: [], latencies: [], tokenUsage: [] };
		const account = createAccount();
		const rotator = createE2eRotator(account, tracking);
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 30);

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3-flash",
				{},
				{
					project: "",
					model: "gemini-3-flash",
					request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
				},
				async () => ({ text: "", inputTokens: 0, outputTokens: 0 }),
				ac.signal,
			);
			assert.equal(outcome.ok, false);
			assert.equal(outcome.status, 499);
			assert.ok(outcome.context, "expected abort outcome to include RotationAttemptContext");
			assert.equal(outcome.context?.account.config.email, account.config.email);
			assert.equal(outcome.context?.endpoint, "aborted");
			assert.ok(typeof outcome.totalMs === "number" && outcome.totalMs >= 0);
		} finally {
			await closeServer(upstream.server);
		}
	});
});

describe("isAntigravityAccountSanction", () => {
	it("matches only the Google Antigravity Terms of Service sanction", async () => {
		const { isAntigravityAccountSanction } = await import("../src/proxy.js");
		const tos = "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.";
		assert.equal(isAntigravityAccountSanction("google-antigravity", tos), true);
		assert.equal(isAntigravityAccountSanction("ollama", tos), false);
		assert.equal(isAntigravityAccountSanction("google-antigravity", "Resource not accessible by integration"), false);
		assert.equal(isAntigravityAccountSanction("google-antigravity", "Account suspended for policy infringement"), false);
		assert.equal(isAntigravityAccountSanction("google-antigravity", "See section 6 for violation of Terms of Service appeals"), false);
		assert.equal(isAntigravityAccountSanction("google-antigravity", JSON.stringify([{ error: { message: tos, status: "PERMISSION_DENIED" } }])), true);
		assert.equal(isAntigravityAccountSanction("google-antigravity", JSON.stringify({ error: { message: "Permission denied", details: [{ text: tos }] } })), false);
	});
});
