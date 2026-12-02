import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildAuthUrl, discoverProject, getOAuthClientConfig, ProjectProvisioningError, SCOPES, setOnboardPollIntervalForTests, warnIfUsingFallbackOAuthCreds } from "../src/providers/google-antigravity/oauth.js";
import { CLIENT_ID, CLIENT_SECRET } from "../src/types.js";

const originalFetch = globalThis.fetch;

beforeEach(() => {
	globalThis.fetch = originalFetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("oauth project discovery", () => {
	it("returns discovered project id from Google", async () => {
		let calls = 0;
		globalThis.fetch = (async () => {
			calls++;
			return new Response(JSON.stringify({ cloudaicompanionProject: { id: "proj-123" } }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;

		const result = await discoverProject("token");
		assert.equal(result.projectId, "proj-123");
		assert.equal(result.source, "google");
		assert.ok(new URL(result.endpoint).hostname.includes("cloudcode-pa"));
		assert.equal(calls, 1);
	});

	it("accepts plain string or projectId/project keys", async () => {
		const cases = [
			{ payload: { cloudaicompanionProject: "proj-string" }, expected: "proj-string" },
			{ payload: { project: "proj-key" }, expected: "proj-key" },
			{ payload: { projectId: "proj-id" }, expected: "proj-id" },
			{ payload: { project: { id: "proj-obj" } }, expected: "proj-obj" },
		];
		for (const { payload, expected } of cases) {
			globalThis.fetch = (async () =>
				new Response(JSON.stringify(payload), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				})) as typeof fetch;
			const result = await discoverProject("token");
			assert.equal(result.projectId, expected);
		}
	});

	it("falls over to the next loadCodeAssist endpoint when one fails", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (new URL(url).hostname === "daily-cloudcode-pa.googleapis.com") {
				return new Response("nope", { status: 404 });
			}
			return new Response(JSON.stringify({ cloudaicompanionProject: "proj-fallback" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;

		const result = await discoverProject("token");
		assert.equal(result.projectId, "proj-fallback");
		assert.equal(new URL(result.endpoint).hostname, "cloudcode-pa.googleapis.com");
	});

	it("provisions a project via onboardUser when loadCodeAssist returns empty", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
			const url = String(input);
			if (url.includes("onboardUser")) {
				return new Response(
					JSON.stringify({ done: true, response: { projectId: "onboarded-proj" } }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			// loadCodeAssist returns 200 but no project (new account)
			return new Response(JSON.stringify({ allowedTiers: [{ id: "free-tier", isDefault: true }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;

		const result = await discoverProject("token");
		assert.equal(result.projectId, "onboarded-proj");
		assert.ok(result.endpoint.includes("onboardUser"));
	});

	it("onboards with free-tier and GET-polls the operation like Antigravity", async () => {
		setOnboardPollIntervalForTests(1);
		const calls: Array<{ method: string; url: string; body?: string }> = [];
		let polls = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			calls.push({ method: init?.method ?? "GET", url, body: init?.body as string | undefined });
			const json = (body: unknown) =>
				new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
			if (url.endsWith(":loadCodeAssist")) return json({ allowedTiers: [{ id: "standard-tier", isDefault: true }] });
			if (url.endsWith(":onboardUser")) return json({ name: "operations/op-1", done: false });
			polls++;
			return polls < 2
				? json({ name: "operations/op-1", done: false })
				: json({ name: "operations/op-1", done: true, response: { cloudaicompanionProject: { id: "new-proj" } } });
		}) as typeof fetch;

		const result = await discoverProject("token");
		assert.equal(result.projectId, "new-proj");
		const onboard = calls.find((c) => c.url.endsWith(":onboardUser"));
		assert.equal(JSON.parse(onboard?.body ?? "{}").tierId, "free-tier");
		const pollCalls = calls.filter((c) => c.url.endsWith("/v1internal/operations/op-1"));
		assert.equal(pollCalls.length, 2);
		assert.ok(pollCalls.every((c) => c.method === "GET"));
		assert.equal(calls.filter((c) => c.url.endsWith(":onboardUser")).length, 1);
	});

	it("explains an ineligible free tier instead of onboarding", async () => {
		let onboardCalls = 0;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			if (String(input).includes("onboardUser")) onboardCalls++;
			return new Response(JSON.stringify({
				ineligibleTiers: [{
					tierId: "free-tier",
					reasonCode: "INELIGIBLE_ACCOUNT",
					reasonMessage: "Account needs verification",
					validationUrl: "https://example.test/verify",
				}],
			}), { status: 200, headers: { "Content-Type": "application/json" } });
		}) as typeof fetch;

		await assert.rejects(discoverProject("token"), (err: unknown) => {
			assert.ok(err instanceof ProjectProvisioningError);
			assert.match(err.userMessage, /INELIGIBLE_ACCOUNT/);
			assert.match(err.userMessage, /https:\/\/example\.test\/verify/);
			return true;
		});
		assert.equal(onboardCalls, 0);
	});

	it("reports a failed onboarding operation with an actionable message", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const body = String(input).includes("onboardUser")
				? { name: "operations/op-2", done: true, error: { code: 9, message: "precondition failed" } }
				: { allowedTiers: [{ id: "free-tier", isDefault: true }] };
			return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
		}) as typeof fetch;

		await assert.rejects(discoverProject("token"), (err: unknown) => {
			assert.ok(err instanceof ProjectProvisioningError);
			assert.match(err.message, /precondition failed/);
			assert.match(err.userMessage, /Open Antigravity once/);
			return true;
		});
	});

	it("fails instead of falling back to a shared project id", async () => {
		globalThis.fetch = (async () => new Response("nope", { status: 404 })) as typeof fetch;

		await assert.rejects(
			discoverProject("token"),
			/Could not discover Cloud Code companion project ID from Google/,
		);
	});
});

describe("oauth fallback credentials warning", () => {
	beforeEach(() => {
		// Reset the once-per-process flag by capturing the original logger.
		// We cannot reset the module-level warnedAboutFallback directly,
		// so the test ensures subsequent calls still return true.
	});

	it("returns false when both env vars are set", () => {
		assert.equal(
			warnIfUsingFallbackOAuthCreds({
				ANTIGRAVITY_CLIENT_ID: "my-id",
				ANTIGRAVITY_CLIENT_SECRET: "my-secret",
			}),
			false,
		);
	});

	it("returns true and logs when env vars are missing", () => {
		const lines: string[] = [];
		const originalWarn = console.warn;
		console.warn = (line?: unknown) => lines.push(String(line));
		try {
			const result = warnIfUsingFallbackOAuthCreds({});
			assert.equal(result, true);
			assert.equal(lines.length, 1);
			assert.match(lines[0], /Using the bundled legacy OAuth client credentials/);
			assert.match(lines[0], /ANTIGRAVITY_CLIENT_ID/);
			assert.match(lines[0], /ANTIGRAVITY_CLIENT_SECRET/);
		} finally {
			console.warn = originalWarn;
		}
	});

	it("uses the legacy client when env vars are absent", () => {
		const config = getOAuthClientConfig({});
		assert.equal(config.clientId, CLIENT_ID);
		assert.equal(config.clientSecret, CLIENT_SECRET);
	});

	it("warns only once per process even if called repeatedly", () => {
		const lines: string[] = [];
		const originalWarn = console.warn;
		console.warn = (line?: unknown) => lines.push(String(line));
		try {
			warnIfUsingFallbackOAuthCreds({});
			const firstCallLines = lines.length;
			warnIfUsingFallbackOAuthCreds({});
			warnIfUsingFallbackOAuthCreds({});
			assert.equal(lines.length, firstCallLines, "warning should not be duplicated");
			// Still returns true because fallback is in use
			assert.equal(warnIfUsingFallbackOAuthCreds({}), true);
		} finally {
			console.warn = originalWarn;
		}
	});

	it("getOAuthClientConfig still works with env override", () => {
		const originalId = process.env.ANTIGRAVITY_CLIENT_ID;
		const originalSecret = process.env.ANTIGRAVITY_CLIENT_SECRET;
		process.env.ANTIGRAVITY_CLIENT_ID = "env-id";
		process.env.ANTIGRAVITY_CLIENT_SECRET = "env-secret";
		try {
			const cfg = getOAuthClientConfig();
			assert.equal(cfg.clientId, "env-id");
			assert.equal(cfg.clientSecret, "env-secret");
		} finally {
			if (originalId === undefined) delete process.env.ANTIGRAVITY_CLIENT_ID;
			else process.env.ANTIGRAVITY_CLIENT_ID = originalId;
			if (originalSecret === undefined) delete process.env.ANTIGRAVITY_CLIENT_SECRET;
			else process.env.ANTIGRAVITY_CLIENT_SECRET = originalSecret;
		}
	});

	it("rejects non-HTTP redirect URIs", () => {
		assert.throws(
			() => getOAuthClientConfig({
				ANTIGRAVITY_CLIENT_ID: "env-id",
				ANTIGRAVITY_CLIENT_SECRET: "env-secret",
				ANTIGRAVITY_REDIRECT_URI: "javascript:alert(1)",
			}),
			/Invalid OAuth redirect URI/,
		);
	});

	it("includes the aicode scope in OAuth SCOPES and auth URLs", () => {
		const aicodeScope = "https://www.googleapis.com/auth/aicode";
		assert.ok(SCOPES.some((scope) => scope === aicodeScope));
		const url = new URL(buildAuthUrl("state-1", "challenge-1"));
		const scopes = (url.searchParams.get("scope") ?? "").split(/\s+/);
		assert.ok(scopes.some((scope) => scope === aicodeScope));
	});
});
