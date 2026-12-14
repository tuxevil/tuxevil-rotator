// End-to-end tests for the proxy flow: getActiveAccount → forwardRequest →
// recordRequest → rotateToNext. Uses a local HTTP server as the Antigravity
// mock. Covers the four key upstream status codes (200, 429, 401, 403-flagged,
// 403-non-flagged) and verifies the rotator's response to each.

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  benchmarkAccount,
  startProxy,
  withRotation,
  type RequestBody,
} from "../src/proxy.js";
import {
	ANTIGRAVITY_ENDPOINTS,
	type AccountRuntime,
	type AntigravitySanction,
	type Config,
} from "../src/types.js";
import {
	getAccountIdentity,
	getCredentialGeneration,
	type AccountRotator,
} from "../src/rotator.js";
import { fetchProviderQuota } from "../src/providers/google-antigravity/quota.js";
import { dynamicCatalog } from "../src/providers/google-antigravity/dynamic-catalog.js";
import { setAntigravityModelsForTest } from "./fixtures/antigravity-catalog.js";

const endpointOverrides = ANTIGRAVITY_ENDPOINTS as unknown as string[];
const originalEndpoints = [...endpointOverrides];

beforeEach(() => {
	setAntigravityModelsForTest([
		"gemini-3.1-pro",
		"gemini-3-flash",
		"gemini-3.7-flash-tiered",
	]);
});

afterEach(() => {
	endpointOverrides.splice(0, endpointOverrides.length, ...originalEndpoints);
	dynamicCatalog.reset();
});

type Capture = { url: string; headers: IncomingMessage["headers"]; body: string };
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function listen(handler: Handler): Promise<{ url: string; close: () => Promise<void> }> {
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
	if (!address || typeof address === "string") throw new Error("bind failed");
	const url = `http://127.0.0.1:${address.port}`;
	return {
		url,
		close: () => new Promise<void>((resolve, reject) =>
			server.close((err) => (err ? reject(err) : resolve())),
		),
	};
}

function makeAccount(email: string, projectId = "test-project"): AccountRuntime {
	return {
		config: { email, projectId, refreshToken: "rt", label: email },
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
		dailyRequestDay: "2026-05-16",
		healthScore: 1,
		tokenBucket: { tokens: 50, lastRefillAt: Date.now() },
	};
}

type RotatorTracking = {
	markExhausted?: number;
	lastMarkExhausted?: { model: string | undefined; cooldownMs: number };
	markFlagged?: number;
	markError?: number;
	recordRequest?: number;
	recordProvider429?: number;
  finishRequest?: number;
  rotations?: number;
};

type RotatorOptions = {
	accounts?: AccountRuntime[];
	accountCount?: number;
	streamRecoveryMaxRetries?: number;
	antigravityApiRetry?: Config["antigravityApiRetry"];
};

function makeRotator(
	account: AccountRuntime,
	tracking: RotatorTracking = {},
	options: RotatorOptions = {},
): AccountRotator {
	tracking.markExhausted ??= 0;
	tracking.markFlagged ??= 0;
	tracking.markError ??= 0;
	tracking.recordRequest ??= 0;
	tracking.recordProvider429 ??= 0;
	tracking.finishRequest ??= 0;
	tracking.rotations ??= 0;
	const accounts = [account, ...(options.accounts || [])];
	let activeIndex = 0;
	return {
		getActiveAccount: async () => accounts[activeIndex],
		getRetryAfterMs: () => 0,
		rotateToNext: async (_model?: string, _failedAccount?: AccountRuntime | number | string) => {
			if (activeIndex >= accounts.length - 1) return null;
			activeIndex += 1;
			tracking.rotations!++;
			return accounts[activeIndex];
		},
		finishRequest: () => { tracking.finishRequest!++; },
		getSafetyJitterMs: () => 0,
		recordUpstreamAttempt: () => {},
		markExhausted: (
			_account: AccountRuntime,
			model: string | undefined,
			cooldownMs: number,
		) => {
			tracking.markExhausted!++;
			tracking.lastMarkExhausted = { model, cooldownMs };
		},
		recordProvider429: () => { tracking.recordProvider429!++; },
		getFlagContext: () => ({
			timerType: "fresh",
			accountQuotaPercent: 0,
			wasProAccount: false,
			accountRequestsLastHour: 0,
			poolSize: 1,
			poolHealthyCount: 1,
			uptimeSeconds: 0,
		}),
		markFlagged: () => { tracking.markFlagged!++; },
		markError: () => { tracking.markError!++; },
		recordRequest: () => { tracking.recordRequest!++; return false; },
		recordProxyEvent: () => {},
		getGlobalDelayMs: () => 0,
		getConfig: () => ({
			streamRecoveryMaxRetries: options.streamRecoveryMaxRetries ?? 2,
			...(options.antigravityApiRetry ? { antigravityApiRetry: options.antigravityApiRetry } : {}),
		}),
		...(options.accountCount !== undefined ? { getAccountCount: () => options.accountCount! } : {}),
		saveState: async () => {},
		getStatus: () => ({ accounts: [] }),
		getOllamaModels: () => [],
		resolveQuotaModelKeyForDisplay: (model: string) => model,
		recordRequestLog: () => {},
		recordLatency: () => {},
		recordTokenUsage: () => {},
	} as unknown as AccountRotator;
}

function makeBody(): RequestBody {
	return {
		project: "compat-placeholder",
		model: "gemini-3.1-pro",
		request: {
			contents: [{ role: "user", parts: [{ text: "hello" }] }],
			generationConfig: { maxOutputTokens: 100 },
		},
	};
}

describe("proxy e2e: 200 happy path", () => {
	it("streams upstream response to caller and records a successful request", async () => {
		const captures: Capture[] = [];
		const upstream = await listen((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				captures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end('data: {"candidates":[{"content":{"parts":[{"text":"hi back"}]}}]}\n\n');
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking = { recordRequest: 0, finishRequest: 0 };
		const rotator = makeRotator(makeAccount("ok@example.com"), tracking);

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{ "user-agent": "test" },
				makeBody(),
				async (response) => {
					const text = await response.text();
					return { upstreamText: text };
				},
			);

			assert.equal(outcome.ok, true);
			if (outcome.ok) {
				assert.equal(outcome.result.upstreamText, 'data: {"candidates":[{"content":{"parts":[{"text":"hi back"}]}}]}\n\n');
				assert.equal(outcome.endpoint, upstream.url);
			}
			assert.equal(tracking.recordRequest, 1, "recordRequest should be called once");
			assert.equal(tracking.finishRequest, 1, "finishRequest should release the account once");
			assert.equal(captures.length, 1);
			assert.match(captures[0].headers.authorization || "", /^Bearer token-ok@example\.com$/);
			// Body is forwarded verbatim, including our model mapping
			assert.match(captures[0].body, /"contents":\[\{"role":"user"/);
		} finally {
			await upstream.close();
		}
	});
});

describe("proxy e2e: hop-by-hop header stripping (S7)", () => {
	it("removes X-Forwarded-For, Forwarded, Via, X-Real-IP and similar proxy headers", async () => {
		const captures: Capture[] = [];
		const upstream = await listen((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				captures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}\n\n');
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const rotator = makeRotator(makeAccount("hh@example.com"));
		try {
			// Headers that the proxy MUST strip. The "connection" header is
			// added by fetch() itself, so we don't test it here (the proxy
			// doesn't have it in forwardHeaders to delete).
			const headers: Record<string, string> = {
				"x-forwarded-for": "1.2.3.4",
				"x-forwarded-host": "evil.example.com",
				"x-forwarded-proto": "https",
				"x-real-ip": "5.6.7.8",
				"forwarded": "for=1.2.3.4",
				"via": "1.1 evil-proxy",
				"upgrade": "websocket",
			};
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				headers,
				makeBody(),
				async () => "ok",
			);
			assert.equal(outcome.ok, true);
			assert.equal(captures.length, 1);
			const got = captures[0].headers;
			assert.equal(got["x-forwarded-for"], undefined, "X-Forwarded-For must be stripped");
			assert.equal(got["x-forwarded-host"], undefined, "X-Forwarded-Host must be stripped");
			assert.equal(got["x-forwarded-proto"], undefined, "X-Forwarded-Proto must be stripped");
			assert.equal(got["x-real-ip"], undefined, "X-Real-IP must be stripped");
			assert.equal(got["forwarded"], undefined, "Forwarded must be stripped");
			assert.equal(got["via"], undefined, "Via must be stripped");
			assert.equal(got["upgrade"], undefined, "Upgrade must be stripped");
		} finally {
			await upstream.close();
		}
	});
});

describe("proxy e2e: pre-flush stream recovery", () => {
  it("rotates after a transport failure and exposes the retry count", async () => {
    const captures: Capture[] = [];
    let calls = 0;
    const upstream = await listen((req, res) => {
      calls += 1;
      if (calls === 1) {
        res.destroy();
        return;
      }
      let body = "";
      req.on("data", (chunk) => { body += chunk.toString(); });
      req.on("end", () => {
        captures.push({ url: req.url || "", headers: req.headers, body });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end("data: ok\n\n");
      });
    });
    endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

    const first = makeAccount("first@example.com");
    const second = makeAccount("second@example.com");
    const rotator = makeRotator(first, {}, {
      accounts: [second],
      streamRecoveryMaxRetries: 2,
    });

    try {
      const outcome = await withRotation(
        rotator,
        "gemini-3.1-pro",
        {},
        makeBody(),
        async (response) => response.text(),
      );

      assert.equal(outcome.ok, true);
      if (outcome.ok) {
        assert.equal(outcome.result, "data: ok\n\n");
        assert.equal(outcome.context?.retries, 1);
      }
      assert.equal(calls, 2);
      assert.equal(captures[0].headers.authorization, "Bearer token-second@example.com");
    } finally {
      await upstream.close();
    }
  });

  it("retries an upstream 503 before returning an error to the client", async () => {
    let calls = 0;
    const upstream = await listen((req, res) => {
      calls += 1;
      req.resume();
      req.once("end", () => {
        if (calls === 1) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("temporarily unavailable");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("recovered");
      });
    });
    endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

    try {
      const outcome = await withRotation(
        makeRotator(makeAccount("first@example.com"), {}, {
          accounts: [makeAccount("second@example.com")],
        }),
        "gemini-3.1-pro",
        {},
        makeBody(),
        async (response) => response.text(),
      );

      assert.equal(outcome.ok, true);
      if (outcome.ok) {
        assert.equal(outcome.result, "recovered");
        assert.equal(outcome.context?.retries, 1);
      }
      assert.equal(calls, 2);
    } finally {
      await upstream.close();
    }
  });

  it("honors the configured retry limit", async () => {
    let calls = 0;
    const upstream = await listen((req, res) => {
      calls += 1;
      req.resume();
      req.once("end", () => {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("still unavailable");
      });
    });
    endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

    try {
      const outcome = await withRotation(
        makeRotator(makeAccount("first@example.com"), {}, {
          accounts: [
            makeAccount("second@example.com"),
            makeAccount("third@example.com"),
            makeAccount("fourth@example.com"),
          ],
          streamRecoveryMaxRetries: 2,
        }),
        "gemini-3.1-pro",
        {},
        makeBody(),
        async () => "should-not-reach",
      );

      assert.equal(outcome.ok, false);
      assert.equal(calls, 3);
      if (!outcome.ok) assert.equal(outcome.context?.retries, 2);
    } finally {
      await upstream.close();
    }
  });

  it("retries on transport error with a single account and recovers", async () => {
    let calls = 0;
    const upstream = await listen((req, res) => {
      calls += 1;
      if (calls === 1) {
        res.destroy();
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end("data: ok from single account\n\n");
      });
    });
    endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

    const singleAccount = makeAccount("single@example.com");
    const rotator = makeRotator(singleAccount, {}, {
      accounts: [],
      streamRecoveryMaxRetries: 2,
    });

    try {
      const outcome = await withRotation(
        rotator,
        "gemini-3.1-pro",
        {},
        makeBody(),
        async (response) => response.text(),
      );

      assert.equal(outcome.ok, true);
      if (outcome.ok) {
        assert.equal(outcome.result, "data: ok from single account\n\n");
        assert.equal(outcome.context?.retries, 1);
      }
      assert.equal(calls, 2);
    } finally {
      await upstream.close();
    }
  });

  it("fails with all retry attempts failed when single account transport error exceeds maxRetries", async () => {
    let calls = 0;
    const upstream = await listen((req, res) => {
      calls += 1;
      res.destroy();
    });
    endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

    const singleAccount = makeAccount("single@example.com");
    const rotator = makeRotator(singleAccount, {}, {
      accounts: [],
      streamRecoveryMaxRetries: 1,
    });

    try {
      const outcome = await withRotation(
        rotator,
        "gemini-3.1-pro",
        {},
        makeBody(),
        async (response) => response.text(),
      );

      assert.equal(outcome.ok, false);
      if (!outcome.ok) {
        assert.equal(outcome.status, 502);
        assert.equal(outcome.errorText, "All retry attempts failed");
        assert.equal(outcome.context?.retries, 1);
      }
      assert.equal(calls, 2);
    } finally {
      await upstream.close();
    }
  });
});

describe("proxy e2e: 429 rate-limited", () => {
	it("marks the account exhausted and returns 429 to the caller with cooldown", async () => {
		const upstream = await listen((req, res) => {
			res.writeHead(429, {
				"Content-Type": "application/json",
				"Retry-After": "120",
			});
			res.end(JSON.stringify({ error: { status: "RATE_LIMITED", message: "rate limit exceeded" } }));
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: RotatorTracking = {
			markExhausted: 0,
			recordProvider429: 0,
			finishRequest: 0,
		};
		const rotator = makeRotator(makeAccount("rl@example.com"), tracking);

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "should-not-reach",
			);

			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.equal(outcome.status, 429);
				// Retry-After: 120 seconds = 120000ms (Antigravity parity, no artificial buffer)
				assert.equal(outcome.retryAfterMs, 120_000);
				assert.equal(outcome.endpoint, upstream.url);
			}
			assert.equal(tracking.markExhausted, 1);
			assert.equal(tracking.recordProvider429, 1);
			assert.equal(tracking.finishRequest, 1, "429 should still release the account once");
		} finally {
			await upstream.close();
		}
	});

	it("uses the full provider reset duration for RESOURCE_EXHAUSTED", async () => {
		const upstream = await listen((req, res) => {
			res.writeHead(429, {
				"Content-Type": "application/json",
			});
			res.end(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "quota exceeded. Resets in 1h20m14s" } }));
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: RotatorTracking = {
			markExhausted: 0,
			recordProvider429: 0,
			finishRequest: 0,
		};
		const rotator = makeRotator(makeAccount("quota@example.com"), tracking);

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "should-not-reach",
			);

			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.equal(outcome.status, 429);
				assert.equal(outcome.retryAfterMs, 4_814_000);
			}
			assert.equal(tracking.finishRequest, 1, "RESOURCE_EXHAUSTED should release the account once");
			assert.deepEqual(tracking.lastMarkExhausted, {
				model: "gemini-3.1-pro",
				cooldownMs: 4_814_000,
			});
		} finally {
			await upstream.close();
		}
	});

	it("falls back to 30 minutes for RESOURCE_EXHAUSTED without a reset duration", async () => {
		const upstream = await listen((_req, res) => {
			res.writeHead(429, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "quota exceeded" } }));
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking: RotatorTracking = {
			markExhausted: 0,
			recordProvider429: 0,
			finishRequest: 0,
		};
		const rotator = makeRotator(makeAccount("quota-fallback@example.com"), tracking);

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "should-not-reach",
			);

			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.equal(outcome.status, 429);
				assert.equal(outcome.retryAfterMs, 1_800_000);
			}
			assert.equal(tracking.finishRequest, 1);
			assert.deepEqual(tracking.lastMarkExhausted, {
				model: "gemini-3.1-pro",
				cooldownMs: 1_800_000,
			});
		} finally {
			await upstream.close();
		}
	});

	it("retries account-scoped RESOURCE_EXHAUSTED with the next account", async () => {
		const attempts: string[] = [];
		const upstream = await listen((req, res) => {
			const authorization = String(req.headers.authorization ?? "");
			attempts.push(authorization);
			if (authorization.includes("token-quota@example.com")) {
				res.writeHead(429, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "quota exceeded" } }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("ok");
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking = { markExhausted: 0, recordProvider429: 0, finishRequest: 0, rotations: 0, recordRequest: 0 };
		const rotator = makeRotator(
			makeAccount("quota@example.com"),
			tracking,
			{ accounts: [makeAccount("healthy@example.com")] },
		);

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "retried-successfully",
			);

			assert.deepEqual(outcome.ok && outcome.result, "retried-successfully");
			assert.equal(attempts.length, 2);
			assert.deepEqual(attempts, ["Bearer token-quota@example.com", "Bearer token-healthy@example.com"]);
			assert.equal(tracking.markExhausted, 1);
			assert.equal(tracking.recordProvider429, 1);
			assert.equal(tracking.rotations, 1);
			// Failed account is released on error before rotation, and retry
			// account is released after successful completion.
			assert.equal(tracking.finishRequest, 2, "failed account and retry request lifecycle must be balanced");
		} finally {
			await upstream.close();
		}
	});

	it("retries RESOURCE_EXHAUSTED through getActiveAccount when rotateToNext defers for switch cooldown", async () => {
		const attempts: string[] = [];
		const upstream = await listen((req, res) => {
			const authorization = String(req.headers.authorization ?? "");
			attempts.push(authorization);
			if (authorization.includes("token-quota-cd@example.com")) {
				res.writeHead(429, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "Individual quota reached. Resets in 2h59m." } }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("ok");
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking = { markExhausted: 0, recordProvider429: 0, finishRequest: 0, rotations: 0, recordRequest: 0 };
		const firstAcc = makeAccount("quota-cd@example.com");
		const replacementAcc = makeAccount("healthy-cd@example.com");
		let switchCooldownPending = false;
		let activeAcc = firstAcc;
		const rotator = makeRotator(firstAcc, tracking, { accounts: [replacementAcc] }) as any;
		rotator.getActiveAccount = async () => {
			if (switchCooldownPending) {
				switchCooldownPending = false;
				activeAcc = replacementAcc;
			}
			return activeAcc;
		};
		rotator.rotateToNext = async () => {
			tracking.rotations += 1;
			switchCooldownPending = true;
			return null;
		};
		rotator.hasPendingSwitchCooldown = () => switchCooldownPending;

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "switched-after-cooldown",
			);

			assert.equal(outcome.ok, true);
			assert.equal(outcome.ok && outcome.result, "switched-after-cooldown");
			assert.deepEqual(attempts, [
				"Bearer token-quota-cd@example.com",
				"Bearer token-healthy-cd@example.com",
			]);
			assert.equal(tracking.rotations, 1);
			assert.equal(tracking.finishRequest, 2);
		} finally {
			await upstream.close();
		}
	});

	it("does not rotate to another account for a generic 429", async () => {
		const upstream = await listen((req, res) => {
			res.writeHead(429, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { status: "RATE_LIMITED", message: "try later" } }));
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking = { rotations: 0 };
		const rotator = makeRotator(
			makeAccount("limited@example.com"),
			tracking,
			{ accounts: [makeAccount("unused@example.com")] },
		);

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "should-not-reach",
			);

			assert.equal(outcome.ok, false);
			assert.equal(tracking.rotations, 0);
		} finally {
			await upstream.close();
		}
	});

	it("retries RESOURCE_EXHAUSTED through the native v1internal route", async () => {
		const attempts: string[] = [];
		const upstream = await listen((req, res) => {
			const authorization = String(req.headers.authorization ?? "");
			attempts.push(authorization);
			if (authorization.includes("token-native-quota@example.com")) {
				res.writeHead(429, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "quota exceeded" } }));
				return;
			}
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end('data: {"response":{"candidates":[{"content":{"parts":[{"text":"native ok"}]}}]}}\n\ndata: [DONE]\n\n');
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking = { rotations: 0 };
		const rotator = makeRotator(
			makeAccount("native-quota@example.com"),
			tracking,
			{ accounts: [makeAccount("native-healthy@example.com")] },
		);
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string") throw new Error("proxy did not bind");

		try {
			const response = await fetch(`http://127.0.0.1:${address.port}/v1internal:streamGenerateContent?alt=sse`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					project: "test-project",
					model: "gemini-3.1-pro",
					request: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
				}),
			});

			assert.equal(response.status, 200);
			assert.match(await response.text(), /native ok/);
			assert.deepEqual(attempts, ["Bearer token-native-quota@example.com", "Bearer token-native-healthy@example.com"]);
			assert.equal(tracking.rotations, 1);
		} finally {
			await new Promise<void>((resolve, reject) => proxy.close((err) => (err ? reject(err) : resolve())));
			await upstream.close();
		}
	});

	it("releases a pre-header abort, admits the queued successor, and preserves nested projectId", async () => {
		const forwardedProjects: string[] = [];
		let upstreamCalls = 0;
		let firstArrivedResolve!: () => void;
		const firstArrived = new Promise<void>((resolve) => {
			firstArrivedResolve = resolve;
		});
		let firstClosedResolve!: () => void;
		const firstClosed = new Promise<void>((resolve) => {
			firstClosedResolve = resolve;
		});
		const upstream = await listen((req, res) => {
			let raw = "";
			req.on("data", (chunk) => { raw += chunk.toString(); });
			req.on("end", () => {
				upstreamCalls++;
				forwardedProjects.push((JSON.parse(raw) as { project: string }).project);
				if (upstreamCalls === 1) {
					res.once("close", firstClosedResolve);
					firstArrivedResolve();
					return;
				}
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end('data: {"response":{"candidates":[{"content":{"parts":[{"text":"successor ok"}]}}]}}\n\ndata: [DONE]\n\n');
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const account = makeAccount("nested-project@example.com");
		account.config = {
			email: account.config.email,
			label: account.config.label,
			projectId: "legacy-project-must-not-win",
			credentials: [{
				provider: "google-antigravity",
				refreshToken: "nested-refresh",
				projectId: " nested-project ",
			}],
		};
		const tracking = { finishRequest: 0, markError: 0 };
		const rotator = makeRotator(account, tracking);
		let leased = false;
		let queuedResolve!: () => void;
		const queued = new Promise<void>((resolve) => {
			queuedResolve = resolve;
		});
		let admitQueued: (() => void) | undefined;
		rotator.getActiveAccount = async (_model?: string, signal?: AbortSignal) => {
			if (!leased) {
				leased = true;
				return account;
			}
			queuedResolve();
			return new Promise<AccountRuntime | null>((resolve) => {
				let settled = false;
				const onAbort = (): void => {
					if (settled) return;
					settled = true;
					resolve(null);
				};
				admitQueued = () => {
					if (settled) return;
					settled = true;
					signal?.removeEventListener("abort", onAbort);
					leased = true;
					resolve(account);
				};
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		};
		rotator.finishRequest = () => {
			tracking.finishRequest++;
			leased = false;
			const admit = admitQueued;
			admitQueued = undefined;
			admit?.();
		};

		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string") throw new Error("proxy did not bind");
		const url = `http://127.0.0.1:${address.port}/v1internal:streamGenerateContent?alt=sse`;
		const requestBody = JSON.stringify({
			project: "client-project-must-not-win",
			model: "gemini-3.1-pro",
			request: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
		});
		const firstController = new AbortController();

		try {
			const firstRequest = fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: requestBody,
				signal: firstController.signal,
			}).then(
				() => assert.fail("the aborted request unexpectedly received headers"),
				(error: unknown) => error,
			);
			await firstArrived;

			const successor = fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: requestBody,
			});
			await queued;
			assert.equal(upstreamCalls, 1, "the successor must wait for the lease");

			firstController.abort();
			await firstRequest;
			const response = await successor;
			assert.equal(response.status, 200);
			assert.match(await response.text(), /successor ok/);
			await firstClosed;

			assert.deepEqual(forwardedProjects, ["nested-project", "nested-project"]);
			assert.equal(tracking.finishRequest, 2);
			assert.equal(tracking.markError, 0, "client aborts must not penalize the account");
			assert.equal(leased, false);
		} finally {
			firstController.abort();
			await new Promise<void>((resolve, reject) => proxy.close((err) => (err ? reject(err) : resolve())));
			await upstream.close();
		}
	});
});

describe("native Code Assist passthrough", () => {
	it("allowlists actions, injects the active project, and preserves JSON responses", async () => {
		const requests: Array<{ action: string; body: Record<string, unknown> }> = [];
		const upstream = await listen((req, res) => {
			const action = (req.url || "").split(":").pop() || "";
			let raw = "";
			req.on("data", (chunk) => { raw += chunk.toString(); });
			req.on("end", () => {
				requests.push({ action, body: JSON.parse(raw) as Record<string, unknown> });
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ models: [{ name: "gemini-3-flash" }] }));
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);
		const account = makeAccount("code-assist@example.com");
		account.config = {
			...account.config,
			projectId: "legacy-project-must-not-win",
			credentials: [{
				provider: "google-antigravity",
				refreshToken: "nested-refresh",
				projectId: " code-assist-project ",
			}],
		};
		const proxy = startProxy(makeRotator(account), 0, "127.0.0.1");
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string") throw new Error("proxy did not bind");

		try {
			const response = await fetch(`http://127.0.0.1:${address.port}/v1internal:fetchAvailableModels`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: "Bearer client-token" },
				body: JSON.stringify({ project: "client-project", metadata: { ideType: "ANTIGRAVITY" } }),
			});
			assert.equal(response.status, 200);
			assert.deepEqual(await response.json(), { models: [{ name: "gemini-3-flash" }] });
			assert.deepEqual(requests, [{
				action: "fetchAvailableModels",
				body: { project: "code-assist-project", metadata: { ideType: "ANTIGRAVITY" } },
			}]);
		} finally {
			await new Promise<void>((resolve, reject) => proxy.close((err) => (err ? reject(err) : resolve())));
			await upstream.close();
		}
	});

	it("uses the same trimmed legacy fallback for quota polling", async () => {
		const account = makeAccount("quota-project@example.com");
		account.config = {
			...account.config,
			projectId: " legacy-quota-project ",
			credentials: [{
				provider: "google-antigravity",
				refreshToken: "nested-refresh",
				projectId: "   ",
			}],
		};
		let forwardedProject: unknown;
		let fetchCount = 0;
		let summaryCount = 0;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (url.includes("oauth2/v2/userinfo")) {
				return new Response(JSON.stringify({ email: "quota-project@example.com" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.includes("loadCodeAssist")) {
				return new Response(JSON.stringify({ cloudaicompanionProject: "legacy-quota-project" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			forwardedProject = JSON.parse(String(init?.body)).project;
			assert.equal(forwardedProject, "legacy-quota-project");
			if (url.includes("retrieveUserQuotaSummary")) {
				summaryCount++;
				return new Response(JSON.stringify({ groups: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.includes("fetchAvailableModels")) {
				fetchCount++;
				return new Response(JSON.stringify({
					models: {
						"gemini-quota-discovered": { quotaInfo: { remainingFraction: 0.5 } },
					},
				}), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response("{}", {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;

		try {
			await fetchProviderQuota(account, {
				log: () => {},
				markFlagged: () => {},
				reportQuotaPollFlag: () => {},
			});
			assert.equal(forwardedProject, "legacy-quota-project");
			assert.equal(fetchCount, 1);
			assert.equal(summaryCount, 1);
			assert.ok(dynamicCatalog.getModel("gemini-quota-discovered"));
			assert.equal(
				dynamicCatalog.hasModelForAccount(
					getAccountIdentity(account),
					"gemini-quota-discovered",
				),
				true,
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("isolates quota-discovered models for same-email accounts with different projects", async () => {
		const first = makeAccount("shared@example.com", "project-a");
		const second = makeAccount("shared@example.com", "project-b");
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input, init) => {
			const project = JSON.parse(String(init?.body)).project as string;
			return new Response(JSON.stringify({
				models: {
					[`gemini-${project}-only`]: { quotaInfo: { remainingFraction: 1 } },
				},
			}), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;

		try {
			const ctx = {
				log: () => {},
				markFlagged: () => {},
				reportQuotaPollFlag: () => {},
			};
			await fetchProviderQuota(first, ctx);
			await fetchProviderQuota(second, ctx);

			const firstId = getAccountIdentity(first);
			const secondId = getAccountIdentity(second);
			assert.notEqual(firstId, secondId);
			assert.equal(dynamicCatalog.hasModelForAccount(firstId, "gemini-project-a-only"), true);
			assert.equal(dynamicCatalog.hasModelForAccount(firstId, "gemini-project-b-only"), false);
			assert.equal(dynamicCatalog.hasModelForAccount(secondId, "gemini-project-b-only"), true);
			assert.equal(dynamicCatalog.hasModelForAccount(secondId, "gemini-project-a-only"), false);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("keeps quota polling usable when runtime catalog entries are malformed", async () => {
		const account = makeAccount("malformed-catalog@example.com", "project-safe");
		account.quota = [{
			modelKey: "gemini",
			displayName: "Gemini",
			percentRemaining: 80,
			resetTime: null,
			timerType: "fresh",
			providerId: "google-antigravity",
		}];
		const accountId = getAccountIdentity(account);
		dynamicCatalog.updateFromEndpointResponse({
			models: {
				"gemini-known-good-before-malformed": {
					quotaInfo: { remainingFraction: 0.8 },
				},
			},
		}, accountId);

		const responses: unknown[] = [
			{ models: null },
			{
				models: {
					"gemini-bad-null-entry": null,
					"gemini-valid-after-bad-entry": {
						maxTokens: null,
						quotaInfo: { remainingFraction: 0.6 },
					},
				},
				tieredModelIds: { bad: [null, 42, ""] },
			},
		];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input) => {
			const url = String(input);
			if (url.includes("fetchAvailableModels")) {
				return new Response(
					JSON.stringify(responses.shift()),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("{}", {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;
		const ctx = {
			log: () => {},
			markFlagged: () => {},
			reportQuotaPollFlag: () => {},
		};

		try {
			await fetchProviderQuota(account, ctx);
			assert.ok(dynamicCatalog.getModel("gemini-known-good-before-malformed"));
			assert.equal(account.quota[0]?.percentRemaining, 80);

			await fetchProviderQuota(account, ctx);
			assert.equal(dynamicCatalog.getModel("gemini-bad-null-entry"), undefined);
			assert.ok(dynamicCatalog.getModel("gemini-valid-after-bad-entry"));
			assert.equal(account.quota[0]?.percentRemaining, 60);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("preserves the last Google quota snapshot when a successful poll has no usable rows", async () => {
		const account = makeAccount("malformed-quota@example.com", "project-safe");
		const accountId = getAccountIdentity(account);
		account.quota = [{
			modelKey: "gemini",
			displayName: "Gemini",
			percentRemaining: 80,
			resetTime: null,
			timerType: "fresh",
			providerId: "google-antigravity",
		}];
		dynamicCatalog.updateFromEndpointResponse({
			defaultAgentModelId: "future-known-good",
			models: {
				"future-known-good": {
					quotaInfo: { remainingFraction: 0.8 },
				},
			},
		}, accountId);
		const originalQuota = structuredClone(account.quota);
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => new Response(JSON.stringify({
			models: {
				gemini: {
					quotaInfo: {
						remainingFraction: 2,
					},
				},
			},
		}), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		})) as typeof fetch;

		try {
			await fetchProviderQuota(account, {
				log: () => {},
				markFlagged: () => {},
				reportQuotaPollFlag: () => {},
			});
			assert.deepEqual(account.quota, originalQuota);
			assert.ok(dynamicCatalog.getModel("future-known-good"));
			assert.equal(
				dynamicCatalog.hasModelForAccount(accountId, "future-known-good"),
				true,
			);
			assert.equal(dynamicCatalog.getDefaultAgentModelId(), "future-known-good");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("ignores a stale quota 401 after replacement credentials arrive during body read", async () => {
		const account = makeAccount("stale-quota-error@example.com", "shared-project");
		const accountId = getAccountIdentity(account);
		const generation = getCredentialGeneration(account, "google-antigravity");
		dynamicCatalog.retainAccounts([{ id: accountId, generation }]);

		let announceBodyRead!: () => void;
		const bodyRead = new Promise<void>((resolve) => {
			announceBodyRead = resolve;
		});
		let releaseBodyRead!: () => void;
		const bodyGate = new Promise<void>((resolve) => {
			releaseBodyRead = resolve;
		});
		const response = new Response("stale credentials", { status: 401 });
		response.text = async () => {
			announceBodyRead();
			await bodyGate;
			return "stale credentials";
		};
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => response) as typeof fetch;
		const effects: string[] = [];

		try {
			const poll = fetchProviderQuota(account, {
				log: () => effects.push("log"),
				reportQuotaPollFlag: () => effects.push("report"),
				markFlagged: () => effects.push("flag"),
			});
			await bodyRead;
			account.config.refreshToken = "replacement-refresh-token";
			dynamicCatalog.retainAccounts([{
				id: getAccountIdentity(account),
				generation: getCredentialGeneration(account, "google-antigravity"),
			}]);
			releaseBodyRead();
			await poll;

			assert.deepEqual(effects, []);
		} finally {
			releaseBodyRead();
			globalThis.fetch = originalFetch;
		}
	});

	it("rejects invalid payloads and unknown operations before upstream forwarding", async () => {
		let upstreamCalls = 0;
		const upstream = await listen((req, res) => {
			upstreamCalls++;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("{}");
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);
		const proxy = startProxy(makeRotator(makeAccount("code-validation@example.com")), 0, "127.0.0.1");
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string") throw new Error("proxy did not bind");

		try {
			const invalid = await fetch(`http://127.0.0.1:${address.port}/v1internal:countTokens`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			});
			assert.equal(invalid.status, 400);

			const unknown = await fetch(`http://127.0.0.1:${address.port}/v1internal:deleteAccount`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email: "nope@example.com" }),
			});
			assert.equal(unknown.status, 404);
			assert.equal(upstreamCalls, 0);
		} finally {
			await new Promise<void>((resolve, reject) => proxy.close((err) => (err ? reject(err) : resolve())));
			await upstream.close();
		}
	});

	it("rotates after a Code Assist transport failure", async () => {
		const attempts: string[] = [];
		const upstream = await listen((req, res) => {
			const authorization = String(req.headers.authorization ?? "");
			attempts.push(authorization);
			req.resume();
			req.on("end", () => {
				if (authorization.includes("code-transport@example.com")) {
					res.destroy();
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);
		const tracking = { rotations: 0 };
		const proxy = startProxy(
			makeRotator(
				makeAccount("code-transport@example.com"),
				tracking,
				{ accounts: [makeAccount("code-healthy@example.com")] },
			),
			0,
			"127.0.0.1",
		);
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string") throw new Error("proxy did not bind");

		try {
			const response = await fetch(`http://127.0.0.1:${address.port}/v1internal:loadCodeAssist`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
			});
			assert.equal(response.status, 200);
			assert.deepEqual(await response.json(), { ok: true });
			assert.deepEqual(attempts, [
				"Bearer token-code-transport@example.com",
				"Bearer token-code-healthy@example.com",
			]);
			assert.equal(tracking.rotations, 1);
		} finally {
			await new Promise<void>((resolve, reject) => proxy.close((err) => (err ? reject(err) : resolve())));
			await upstream.close();
		}
	});
});

describe("proxy e2e: 401 unauthorized", () => {
	it("flags the account, rotates, and uses the new account on the next attempt", async () => {
		const flags: Capture[] = [];
		const upstream = await listen((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				flags.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(401, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { status: "UNAUTHENTICATED", message: "Request had invalid auth credentials." } }));
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking = { markProviderInvalid: 0, finishRequest: 0 };
		const flaggedAccount = makeAccount("bad@example.com");
		// Make the rotator return null after the 401 to simulate "no replacement"
		const rotator = {
			getActiveAccount: async () => flaggedAccount,
			rotateToNext: async () => null,
			finishRequest: () => { tracking.finishRequest++; },
			getSafetyJitterMs: () => 0,
			recordUpstreamAttempt: () => {},
			markExhausted: () => {},
			recordProvider429: () => {},
			getRetryAfterMs: () => 0,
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
			markProviderInvalid: () => { tracking.markProviderInvalid++; },
			markError: () => {},
			recordRequest: () => false,
			recordProxyEvent: () => {},
			getGlobalDelayMs: () => 0,
		} as unknown as AccountRotator;

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "should-not-reach",
			);

			// After a 401, withRotation should:
			//  1. invalidate the provider credential (not flag the whole account)
			//  2. try to rotate
			//  3. find no replacement and return 503/429 "no accounts available"
			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.ok([429, 503].includes(outcome.status), `expected 429 or 503, got ${outcome.status}`);
			}
			assert.equal(tracking.markProviderInvalid, 1, "provider should be invalidated exactly once");
			assert.equal(tracking.finishRequest, 1, "401 should release the flagged account once");
			assert.equal(flags.length, 1, "upstream should be hit exactly once before rotation");
		} finally {
			await upstream.close();
		}
	});
});

describe("proxy e2e: 403 flagged (infringement)", () => {
	it("invalidates only the failing provider with the 'infring' pattern and reports telemetry", async () => {
		const upstream = await listen((req, res) => {
			res.writeHead(403, { "Content-Type": "application/json" });
			res.end(JSON.stringify({
				error: { status: "PERMISSION_DENIED", message: "Account suspended for policy infringement" },
			}));
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking = { invalidated: [] as string[], markFlagged: 0, finishRequest: 0 };
		const rotator = {
			getActiveAccount: async () => makeAccount("flag@example.com"),
			rotateToNext: async () => null,
			finishRequest: () => { tracking.finishRequest++; },
			getSafetyJitterMs: () => 0,
			recordUpstreamAttempt: () => {},
			markExhausted: () => {},
			recordProvider429: () => {},
			getRetryAfterMs: () => 0,
			getFlagContext: () => ({
				timerType: "5h",
				accountQuotaPercent: 50,
				wasProAccount: true,
				accountRequestsLastHour: 100,
				poolSize: 5,
				poolHealthyCount: 4,
				uptimeSeconds: 600,
			}),
			markFlagged: () => { tracking.markFlagged++; },
			markProviderInvalid: (_account: AccountRuntime, providerId: string) => {
				tracking.invalidated.push(providerId);
			},
			markError: () => {},
			recordRequest: () => false,
			recordProxyEvent: () => {},
			getGlobalDelayMs: () => 0,
		} as unknown as AccountRotator;

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "should-not-reach",
			);

			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.ok([429, 503].includes(outcome.status));
			}
			assert.deepEqual(tracking.invalidated, ["google-antigravity"], "flagged 403 invalidates only the failing provider");
			assert.equal(tracking.markFlagged, 0, "flagged 403 must not quarantine the whole account");
			assert.equal(tracking.finishRequest, 1, "flagged 403 should release the account once");
		} finally {
			await upstream.close();
		}
	});
});

describe("proxy e2e: 403 non-flagged", () => {
	async function run403(body: unknown, email: string) {
		const upstream = await listen((req, res) => {
			res.writeHead(403, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);
		const tracking = { markFlagged: 0, markError: 0, finishRequest: 0 };
		const invalidated: string[] = [];
		const rotator = makeRotator(makeAccount(email), tracking);
		(rotator as unknown as {
			markProviderInvalid: (account: AccountRuntime, providerId: string) => void;
		}).markProviderInvalid = (_account, providerId) => { invalidated.push(providerId); };
		try {
			const outcome = await withRotation(rotator, "gemini-3.1-pro", {}, makeBody(), async () => "should-not-reach");
			return { outcome, tracking, invalidated };
		} finally {
			await upstream.close();
		}
	}

	it("invalidates only the failing provider on a generic 403", async () => {
		const { outcome, tracking, invalidated } = await run403(
			{ error: { status: "PERMISSION_DENIED", message: "Resource not accessible by integration" } },
			"forbid@example.com",
		);
		assert.equal(outcome.ok, false);
		if (!outcome.ok) assert.ok([403, 429, 503].includes(outcome.status));
		assert.deepEqual(invalidated, ["google-antigravity"], "a generic 403 is scoped to the failing provider");
		assert.equal(tracking.markFlagged, 0, "a generic 403 must not quarantine the whole account");
		assert.equal(tracking.finishRequest, 1, "403 should release the account once");
	});

	it("marks VALIDATION_REQUIRED as account verification without quarantine", async () => {
		const reasons: string[] = [];
		const upstream = await listen((req, res) => {
			res.writeHead(403, { "Content-Type": "application/json" });
			res.end(JSON.stringify({
				error: {
					code: 403,
					status: "PERMISSION_DENIED",
					message: "Verify your account to continue.",
					details: [{
						"@type": "type.googleapis.com/google.rpc.ErrorInfo",
						reason: "VALIDATION_REQUIRED",
						metadata: { validation_url: "https://accounts.google.com/signin/continue?x=1" },
					}],
				},
			}));
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);
		const tracking = { markFlagged: 0, markError: 0, finishRequest: 0 };
		const rotator = makeRotator(makeAccount("verify@example.com"), tracking);
		(rotator as unknown as {
			markProviderInvalid: (account: AccountRuntime, providerId: string, reason: string) => void;
		}).markProviderInvalid = (_account, _providerId, reason) => { reasons.push(reason); };
		try {
			const outcome = await withRotation(rotator, "gemini-3.1-pro", {}, makeBody(), async () => "should-not-reach");
			assert.equal(outcome.ok, false);
			assert.equal(reasons.length, 1);
			assert.match(reasons[0], /VALIDATION_REQUIRED/);
			assert.match(reasons[0], /https:\/\/accounts\.google\.com\/signin\/continue\?x=1/);
			assert.equal(tracking.markFlagged, 0, "verification is not a ToS sanction");
		} finally {
			await upstream.close();
		}
	});

	it("pauses the provider on a location 403 without invalidating the credential", async () => {
		const upstream = await listen((req, res) => {
			res.writeHead(403, { "Content-Type": "application/json" });
			res.end(JSON.stringify({
				error: {
					code: 403,
					status: "PERMISSION_DENIED",
					message: "User location is not supported for the API use.",
					details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "LOCATION_NOT_ELIGIBLE" }],
				},
			}));
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);
		const tracking = { markFlagged: 0, markError: 0, finishRequest: 0 };
		const invalidated: string[] = [];
		const cooldowns: Array<{ providerId: string; durationMs: number }> = [];
		const rotator = makeRotator(makeAccount("geo@example.com"), tracking);
		Object.assign(rotator as object, {
			markProviderInvalid: (_account: AccountRuntime, providerId: string) => { invalidated.push(providerId); },
			setProviderCooldown: (_account: AccountRuntime, providerId: string, durationMs: number) => {
				cooldowns.push({ providerId, durationMs });
			},
		});
		try {
			const outcome = await withRotation(rotator, "gemini-3.1-pro", {}, makeBody(), async () => "should-not-reach");
			assert.equal(outcome.ok, false);
			assert.deepEqual(invalidated, [], "a region block must not burn the credential");
			assert.deepEqual(cooldowns, [{ providerId: "google-antigravity", durationMs: 30 * 60 * 1000 }]);
			assert.equal(tracking.markFlagged, 0);
		} finally {
			await upstream.close();
		}
	});

	it("does not invalidate anything on a model-scoped entitlement 403", async () => {
		const { outcome, invalidated, tracking } = await run403(
			{ error: { code: "MODEL_NOT_SUPPORTED_FOR_PLAN", message: "Model not available for this plan" } },
			"entitlement@example.com",
		);
		assert.equal(outcome.ok, false);
		if (!outcome.ok) assert.equal(outcome.status, 403);
		assert.deepEqual(invalidated, [], "a plan/entitlement 403 concerns one model, not the provider");
		assert.equal(tracking.markFlagged, 0);
	});

	for (const [variant, message] of [
		["observed message", "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product."],
		["structured reason", "Permission denied"],
	]) {
		it(`returns the Antigravity ToS 403 without rotating (${variant})`, async () => {
			const attempts: Array<string | undefined> = [];
			const upstream = await listen((req, res) => {
				attempts.push(req.headers.authorization);
				req.resume();
				res.writeHead(403, { "Content-Type": "application/json" });
				res.end(JSON.stringify({
					error: {
						code: 403,
						message,
						status: "PERMISSION_DENIED",
						details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" }],
					},
				}));
			});
			endpointOverrides.splice(0, endpointOverrides.length, upstream.url);
			const tracking: RotatorTracking = {};
			const quarantined: Array<{ email: string; sanction: AntigravitySanction }> = [];
			const invalidated: string[] = [];
			const rotator = makeRotator(makeAccount("tos@example.com"), tracking, {
				accounts: [makeAccount("replacement@example.com")],
			});
			Object.assign(rotator as object, {
				quarantineAccountAfterForbidden: async (account: AccountRuntime, sanction: AntigravitySanction) => {
					account.flagged = true;
					quarantined.push({ email: account.config.email, sanction });
				},
				markProviderInvalid: (_account: AccountRuntime, providerId: string) => { invalidated.push(providerId); },
			});
			try {
				const outcome = await withRotation(rotator, "gemini-3.1-pro", {}, makeBody(), async () => assert.fail("expected a 403"));
				assert.equal(outcome.ok, false);
				if (!outcome.ok) assert.equal(outcome.status, 403);
				assert.deepEqual(attempts, ["Bearer token-tos@example.com"]);
				assert.equal(tracking.rotations, 0);
				assert.equal(tracking.finishRequest, 1);
				assert.deepEqual(quarantined, [{
					email: "tos@example.com",
					sanction: {
						operation: "generation",
						httpStatus: 403,
						googleStatus: "PERMISSION_DENIED",
						googleReason: "TOS_VIOLATION",
					},
				}]);
				assert.deepEqual(invalidated, []);
			} finally {
				await upstream.close();
			}
		});
	}
});

describe("proxy e2e: ToS sanction outside generation", () => {
	const message = "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.";
	const sanctionBody = JSON.stringify({
		error: {
			code: 403,
			message,
			status: "PERMISSION_DENIED",
			details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" }],
		},
	});

	it("quarantines from a native Code Assist 403 and stops before the next request", async () => {
		let calls = 0;
		const upstream = await listen((req, res) => {
			calls++;
			req.resume();
			res.writeHead(403, { "Content-Type": "application/json" });
			res.end(sanctionBody);
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);
		const account = makeAccount("code-assist-tos@example.com");
		const quarantined: AntigravitySanction[] = [];
		const rotator = makeRotator(account);
		Object.assign(rotator as object, {
			quarantineAccountAfterForbidden: async (target: AccountRuntime, sanction: AntigravitySanction) => {
				target.flagged = true;
				quarantined.push(sanction);
			},
		});
		const proxy = startProxy(rotator, 0, "127.0.0.1");
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string") throw new Error("proxy did not bind");
		try {
			const url = `http://127.0.0.1:${address.port}/v1internal:loadCodeAssist`;
			const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ metadata: {} }) };
			const first = await fetch(url, init);
			assert.equal(first.status, 403);
			await first.text();
			assert.deepEqual(quarantined, [{
				operation: "loadCodeAssist",
				httpStatus: 403,
				googleStatus: "PERMISSION_DENIED",
				googleReason: "TOS_VIOLATION",
			}]);
			const second = await fetch(url, init);
			assert.equal(second.status, 503);
			await second.text();
			assert.equal(calls, 1, "no further upstream calls after quarantine");
		} finally {
			await new Promise<void>((resolve, reject) => proxy.close((err) => (err ? reject(err) : resolve())));
			await upstream.close();
		}
	});

	it("quarantines from a benchmark 403 without exposing the raw body", async () => {
		const upstream = await listen((req, res) => {
			req.resume();
			res.writeHead(403, { "Content-Type": "application/json" });
			res.end(sanctionBody);
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);
		const account = makeAccount("benchmark-tos@example.com");
		const quarantined: AntigravitySanction[] = [];
		const rotator = makeRotator(account);
		Object.assign(rotator as object, {
			getConfig: () => ({ maxConcurrentRequestsPerAccount: 5 }),
			ensureValidToken: async () => {},
			startRequest: () => {},
			quarantineAccountAfterForbidden: async (target: AccountRuntime, sanction: AntigravitySanction) => {
				target.flagged = true;
				quarantined.push(sanction);
			},
		});
		try {
			const result = await benchmarkAccount(rotator, account);
			assert.equal(result.status, "failed");
			assert.equal(quarantined[0]?.operation, "benchmark");
			assert.equal(quarantined[0]?.googleReason, "TOS_VIOLATION");
			assert.doesNotMatch(result.error ?? "", /appeal/);
			const skipped = await benchmarkAccount(rotator, account);
			assert.equal(skipped.status, "skipped");
		} finally {
			await upstream.close();
		}
	});
});

describe("proxy e2e: 5xx & single-account Antigravity parity", () => {
	it("aborts immediately on HTTP 500 without rotating or retrying", async () => {
		let calls = 0;
		const upstream = await listen((req, res) => {
			calls += 1;
			req.resume();
			req.once("end", () => {
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end("internal error");
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking = { markError: 0, finishRequest: 0, rotations: 0 };
		const rotator = makeRotator(makeAccount("err500@example.com"), tracking, {
			accounts: [makeAccount("unused@example.com")],
			accountCount: 2,
		});

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "should-not-reach",
			);

			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.equal(outcome.status, 500);
			}
			assert.equal(calls, 1);
			assert.equal(tracking.rotations, 0);
			assert.equal(tracking.markError, 1);
			assert.equal(tracking.finishRequest, 1);
		} finally {
			await upstream.close();
		}
	});

	it("rotates on MODEL_CAPACITY_EXHAUSTED (503 / 429) without disabling the account", async () => {
		for (const status of [503, 429]) {
			let calls = 0;
			const upstream = await listen((req, res) => {
				calls += 1;
				req.resume();
				req.once("end", () => {
					res.writeHead(status, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							error: {
								message: "No capacity available",
								details: [{ metadata: { reason: "MODEL_CAPACITY_EXHAUSTED" } }],
							},
						}),
					);
				});
			});
			endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

			const tracking = { markError: 0, finishRequest: 0, rotations: 0 };
			const rotator = makeRotator(makeAccount("cap@example.com"), tracking, {
				accounts: [makeAccount("unused@example.com")],
				accountCount: 2,
			});

			try {
				const outcome = await withRotation(
					rotator,
					"gemini-3.1-pro",
					{},
					makeBody(),
					async () => "should-not-reach",
				);

				assert.equal(outcome.ok, false);
				if (!outcome.ok) {
					assert.ok([429, 503].includes(outcome.status));
				}
				assert.equal(calls, 2, "capacity errors should rotate to the next account");
				assert.equal(tracking.rotations, 1);
				assert.equal(tracking.markError, 0, "capacity is model-wide, not an account fault");
				assert.equal(tracking.finishRequest, 2);
			} finally {
				await upstream.close();
			}
		}
	});

	it("marks the account in error and rotates on retryable 502 when no replacement remains", async () => {
		const captures: Capture[] = [];
		const upstream = await listen((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				captures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(502, { "Content-Type": "application/json" });
				res.end("bad gateway");
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const tracking = { markError: 0, finishRequest: 0 };
		const rotator = makeRotator(makeAccount("err502@example.com"), tracking, {
			accounts: [],
		});

		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async () => "should-not-reach",
			);

			// After 502 with no replacement, should return 429/503
			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.ok([429, 503].includes(outcome.status));
			}
			assert.equal(tracking.markError, 1, "502 should call markError");
			assert.equal(tracking.finishRequest, 1, "5xx should release the account once");
		} finally {
			await upstream.close();
		}
	});

	it("applies runWithAntigravityApiRetry on single-account network, 429, and 503 failures", async () => {
		for (const mode of ["network", "429", "503"] as const) {
			let calls = 0;
			const upstream = await listen((req, res) => {
				calls += 1;
				if (calls <= 2) {
					if (mode === "network") {
						res.destroy();
						return;
					}
					req.resume();
					req.once("end", () => {
						res.writeHead(mode === "429" ? 429 : 503, {
							"Content-Type": "application/json",
						});
						res.end(
							mode === "429"
								? JSON.stringify({ error: { status: "RATE_LIMITED", retryDelay: "0.01s" } })
								: "PREFILL_QUEUE_OVERLOADED",
						);
					});
					return;
				}
				req.resume();
				req.once("end", () => {
					res.writeHead(200, { "Content-Type": "text/event-stream" });
					res.end("data: recovered\n\n");
				});
			});
			endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

			const rotator = makeRotator(makeAccount("single-twin@example.com"), {}, {
				accountCount: 1,
				antigravityApiRetry: {
					enabled: true,
					maxRetries: 4,
					initialSleepDurationMs: 1,
					maxSleepDurationMs: 5,
				},
			});

			try {
				const outcome = await withRotation(
					rotator,
					"gemini-3.1-pro",
					{},
					makeBody(),
					async (response) => response.text(),
				);
				assert.equal(outcome.ok, true, `Expected ${mode} single-account failure to recover`);
				assert.equal(calls, 3);
				if (outcome.ok) {
					assert.equal(outcome.result, "data: recovered\n\n");
					assert.equal(outcome.context?.retries, 2);
				}
			} finally {
				await upstream.close();
			}
		}
	});

	it("rotates to another account after exhausting single-account retries on network, 429, and 503 failures", async () => {
		for (const mode of ["network", "429", "503"] as const) {
			const attemptsByToken: string[] = [];
			const upstream = await listen((req, res) => {
				const auth = String(req.headers.authorization ?? "");
				attemptsByToken.push(auth);
				if (auth.includes("token-primary@example.com")) {
					if (mode === "network") {
						res.destroy();
						return;
					}
					req.resume();
					req.once("end", () => {
						res.writeHead(mode === "429" ? 429 : 503, {
							"Content-Type": "application/json",
						});
						res.end(
							mode === "429"
								? JSON.stringify({ error: { status: "RATE_LIMITED", retryDelay: "0.01s" } })
								: "PREFILL_QUEUE_OVERLOADED",
						);
					});
					return;
				}
				req.resume();
				req.once("end", () => {
					res.writeHead(200, { "Content-Type": "text/event-stream" });
					res.end("data: rotated-after-retries\n\n");
				});
			});
			endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

			const tracking = { rotations: 0, markError: 0, markExhausted: 0 };
			const rotator = makeRotator(makeAccount("primary@example.com"), tracking, {
				accounts: [makeAccount("backup@example.com")],
				antigravityApiRetry: {
					enabled: true,
					maxRetries: 2,
					initialSleepDurationMs: 1,
					maxSleepDurationMs: 5,
				},
			});

			try {
				const outcome = await withRotation(
					rotator,
					"gemini-3.1-pro",
					{},
					makeBody(),
					async (response) => response.text(),
				);
				assert.equal(outcome.ok, true, `Expected ${mode} to rotate to backup after exhausting primary retries`);
				assert.equal(tracking.rotations, 1);
				assert.deepEqual(attemptsByToken, [
					"Bearer token-primary@example.com",
					"Bearer token-primary@example.com",
					"Bearer token-primary@example.com",
					"Bearer token-backup@example.com",
				]);
				if (outcome.ok) {
					assert.equal(outcome.result, "data: rotated-after-retries\n\n");
				}
			} finally {
				await upstream.close();
			}
		}
	});
});

describe("proxy e2e: native Gemini thinkingLevel passthrough", () => {
	it("forwards generationConfig.thinkingConfig.thinkingLevel unchanged to upstream", async () => {
		const captures: Capture[] = [];
		const upstream = await listen((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				captures.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end('data: {"response":{"candidates":[{"content":{"parts":[{"text":"tiered ok"}]}}]}}\n\n');
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, upstream.url);

		const proxy = startProxy(makeRotator(makeAccount("tiered@example.com")), 0, "127.0.0.1");
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string") throw new Error("proxy did not bind");

		try {
			const response = await fetch(`http://127.0.0.1:${address.port}/v1internal:streamGenerateContent?alt=sse`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					project: "test-project",
					model: "gemini-3.7-flash-tiered",
					request: {
						contents: [{ role: "user", parts: [{ text: "hello" }] }],
						generationConfig: {
							maxOutputTokens: 512,
							thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
						},
					},
				}),
			});

			assert.equal(response.status, 200);
			assert.match(await response.text(), /tiered ok/);

			const forwarded = JSON.parse(captures[0].body) as {
				model: string;
				request: {
					generationConfig: {
						thinkingConfig?: { thinkingLevel?: string; includeThoughts?: boolean };
					};
				};
			};
			assert.equal(forwarded.model, "gemini-3.7-flash-tiered");
			assert.deepEqual(forwarded.request.generationConfig.thinkingConfig, {
				includeThoughts: true,
				thinkingLevel: "HIGH",
			});
		} finally {
			await new Promise<void>((resolve, reject) => proxy.close((err) => (err ? reject(err) : resolve())));
			await upstream.close();
		}
	});
});

describe("proxy e2e: endpoint cascade", () => {
	it("falls back from daily to prod endpoint when daily returns 404", async () => {
		const dailyHits: Capture[] = [];
		const prodHits: Capture[] = [];
		const daily = await listen((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				dailyHits.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { code: 404, message: "not on daily", status: "NOT_FOUND" } }));
			});
		});
		const prod = await listen((req, res) => {
			let body = "";
			req.on("data", (chunk) => { body += chunk.toString(); });
			req.on("end", () => {
				prodHits.push({ url: req.url || "", headers: req.headers, body });
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end('data: {"candidates":[{"content":{"parts":[{"text":"fallback ok"}]}}]}\n\n');
			});
		});
		endpointOverrides.splice(0, endpointOverrides.length, daily.url, prod.url);

		const rotator = makeRotator(makeAccount("cascade@example.com"));
		try {
			const outcome = await withRotation(
				rotator,
				"gemini-3.1-pro",
				{},
				makeBody(),
				async (response) => ({ text: await response.text() }),
			);
			assert.equal(outcome.ok, true);
			if (outcome.ok) {
				assert.equal(outcome.endpoint, prod.url);
			}
			assert.equal(dailyHits.length, 1);
			assert.equal(prodHits.length, 1);
		} finally {
			await daily.close();
			await prod.close();
		}
	});
});
