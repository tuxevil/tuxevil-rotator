import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/types.js";

const testDir = mkdtempSync(join(tmpdir(), "tuxevil-sticky-free-"));
const savedEnv = {
	TUXEVIL_ROTATOR_DIR: process.env.TUXEVIL_ROTATOR_DIR,
	PI_ROTATOR_DIR: process.env.PI_ROTATOR_DIR,
	DATABASE_URL: process.env.DATABASE_URL,
	TUXEVIL_ROTATOR_DATABASE_URL: process.env.TUXEVIL_ROTATOR_DATABASE_URL,
	PI_ROTATOR_DATABASE_URL: process.env.PI_ROTATOR_DATABASE_URL,
};
process.env.TUXEVIL_ROTATOR_DIR = testDir;
process.env.PI_ROTATOR_DIR = testDir;
delete process.env.DATABASE_URL;
delete process.env.TUXEVIL_ROTATOR_DATABASE_URL;
delete process.env.PI_ROTATOR_DATABASE_URL;

const { AccountRotator } = await import("../src/rotator.js");
const { initDb, closeDb } = await import("../src/db-store.js");
const { AGY_QUOTA_POOL_CLAUDE, AGY_QUOTA_POOL_GEMINI, agyModelCatalog } = await import(
	"../src/providers/antigravity-agy/catalog.js"
);
const { getAccountIdentity } = await import("../src/account-identity.js");
const { ANTIGRAVITY_AGY_PROVIDER_ID } = await import(
	"../src/providers/antigravity-agy/identity.js"
);

// Config order mirrors production: a Pro account sits before the Free ones.
function makeConfig(tiers: string[]): Config {
	return {
		proxyPort: 51200,
		bindHost: "127.0.0.1",
		routingPolicy: "sticky-quota",
		requestsPerRotation: 30,
		rotateOnQuotaDrop: 0,
		quotaPollIntervalMs: 900000,
		accounts: tiers.map((tier, i) => ({
			email: `acc${i}@example.com`,
			refreshToken: `rt${i}`,
			projectId: `p${i}`,
			tier,
		})),
	} as unknown as Config;
}

function newRotator(tiers: string[]): any {
	const rotator = new AccountRotator(makeConfig(tiers)) as any;
	rotator.stopQuotaPolling();
	rotator.ensureValidToken = async () => {};
	for (const account of rotator.accounts) {
		account.quota = [
			{ modelKey: "gemini", displayName: "G", percentRemaining: 80, resetTime: null, timerType: "7d" },
		];
	}
	return rotator;
}

describe("sticky-quota prefers Free accounts when the pin moves", () => {
	before(async () => {
		process.env.TUXEVIL_ROTATOR_DIR = testDir;
		await initDb();
	});

	after(async () => {
		await closeDb();
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(testDir, { recursive: true, force: true });
	});

	it("moves the pin to a Free account before a Pro one that comes earlier in the config", () => {
		// [pro, pro, free, free]: the shared account is index 0 and gets exhausted.
		const rotator = newRotator(["pro", "pro", "free", "free"]);
		rotator.accounts[0].cooldownsByModel["gemini"] = Date.now() + 60 * 60_000;
		const picked = rotator.pickBestModelAccount("gemini", Date.now(), 0);
		assert.equal(picked?.config.email, "acc2@example.com", "the first Free account must win");
	});

	it("falls back to the first available Pro account when no Free account can serve", () => {
		// [pro, pro, free]: the Free account is out of quota, so the first Pro takes over.
		const rotator = newRotator(["pro", "pro", "free"]);
		rotator.accounts[0].cooldownsByModel["gemini"] = Date.now() + 60 * 60_000;
		rotator.accounts[2].quota = [
			{ modelKey: "gemini", displayName: "G", percentRemaining: 0, resetTime: null, timerType: "7d" },
		];
		const picked = rotator.pickBestModelAccount("gemini", Date.now(), 0);
		assert.equal(picked?.config.email, "acc1@example.com", "the first available Pro takes the pin");
	});

	it("keeps the configured circular order when every candidate is Pro", () => {
		const rotator = newRotator(["pro", "pro", "pro"]);
		rotator.accounts[0].cooldownsByModel["gemini"] = Date.now() + 60 * 60_000;
		const picked = rotator.pickBestModelAccount("gemini", Date.now(), 0);
		assert.equal(picked?.config.email, "acc1@example.com", "the next account in order, as before");
	});

	it("does not change tier-first or timer-first ordering", () => {
		const tierFirst = newRotator(["pro", "free"]);
		tierFirst.config.routingPolicy = "tier-first";
		const picked = tierFirst.pickBestModelAccount("gemini", Date.now(), -1);
		assert.equal(picked?.config.email, "acc0@example.com", "tier-first still prefers the better tier");
	});

	it("rotates agy:gemini and agy:claude independently by soonest weekly reset", async () => {
		const now = Date.now();
		const isoInHours = (h: number) => new Date(now + h * 3600_000).toISOString();
		const config = {
			proxyPort: 51200,
			bindHost: "127.0.0.1",
			routingPolicy: "sticky-quota",
			requestsPerRotation: 0,
			rotateOnQuotaDrop: 0,
			quotaPollIntervalMs: 900000,
			accounts: ["pro", "pro", "free"].map((tier, i) => ({
				email: `agy${i}@example.com`,
				refreshToken: `rt${i}`,
				projectId: `p${i}`,
				tier,
				provider: ANTIGRAVITY_AGY_PROVIDER_ID,
				credentials: [
					{
						provider: ANTIGRAVITY_AGY_PROVIDER_ID,
						providerAccountId: `sub-${i}`,
						refreshToken: `rt${i}`,
					},
				],
			})),
		} as unknown as Config;

		const rotator = new AccountRotator(config) as any;
		rotator.stopQuotaPolling();
		rotator.modelState.clear();
		rotator.ensureValidToken = async () => {};
		rotator.ensureValidTokenForModel = async () => {};
		try {
			// acc0: gemini weekly in 4h (pro), claude fresh
			rotator.accounts[0].quota = [
				{
					modelKey: AGY_QUOTA_POOL_GEMINI,
					displayName: "AGY Gemini",
					providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
					percentRemaining: 80,
					resetTime: isoInHours(4),
					timerType: "7d",
					windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 80, resetTime: isoInHours(4), durationMs: 7 * 24 * 3600_000, active: true }],
				},
				{
					modelKey: AGY_QUOTA_POOL_CLAUDE,
					displayName: "AGY Claude",
					providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
					percentRemaining: 100,
					resetTime: null,
					timerType: "fresh",
					windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 100, resetTime: null, durationMs: 7 * 24 * 3600_000, active: false }],
				},
			];
			// acc1: gemini 0%, claude weekly in 3h (pro) -> must win claude over free acc2
			rotator.accounts[1].quota = [
				{
					modelKey: AGY_QUOTA_POOL_GEMINI,
					displayName: "AGY Gemini",
					providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
					percentRemaining: 0,
					resetTime: isoInHours(2),
					timerType: "7d",
				},
				{
					modelKey: AGY_QUOTA_POOL_CLAUDE,
					displayName: "AGY Claude",
					providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
					percentRemaining: 38,
					resetTime: isoInHours(3),
					timerType: "7d",
					windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 38, resetTime: isoInHours(3), durationMs: 7 * 24 * 3600_000, active: true }],
				},
			];
			// acc2: free tier, both weekly in 48h
			rotator.accounts[2].quota = [
				{
					modelKey: AGY_QUOTA_POOL_GEMINI,
					displayName: "AGY Gemini",
					providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
					percentRemaining: 90,
					resetTime: isoInHours(48),
					timerType: "7d",
					windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 90, resetTime: isoInHours(48), durationMs: 7 * 24 * 3600_000, active: true }],
				},
				{
					modelKey: AGY_QUOTA_POOL_CLAUDE,
					displayName: "AGY Claude",
					providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
					percentRemaining: 90,
					resetTime: isoInHours(48),
					timerType: "7d",
					windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 90, resetTime: isoInHours(48), durationMs: 7 * 24 * 3600_000, active: true }],
				},
			];

			const gem = await rotator.getActiveAccount(AGY_QUOTA_POOL_GEMINI, undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(gem?.config.email, "agy0@example.com");
			rotator.finishRequest(gem, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

			const cla = await rotator.getActiveAccount(AGY_QUOTA_POOL_CLAUDE, undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(cla?.config.email, "agy1@example.com");
			rotator.finishRequest(cla, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);

			assert.equal(rotator.modelState.get(AGY_QUOTA_POOL_GEMINI)?.activeAccountIndex, 0);
			assert.equal(rotator.modelState.get(AGY_QUOTA_POOL_CLAUDE)?.activeAccountIndex, 1);

			const targets = rotator.getActiveAgyPollTargets() as Set<any>;
			assert.deepEqual(
				Array.from(targets, (acc) => acc.config.email).sort(),
				["agy0@example.com", "agy1@example.com"],
			);
		} finally {
			clearTimeout(rotator.stateSaveTimer);
			rotator.stateSaveTimer = null;
			rotator.clearRequestWaiterWake?.();
		}
	});

	it("still prefers Free accounts on equal fresh weekly resets", () => {
		const config = {
			proxyPort: 51200,
			bindHost: "127.0.0.1",
			routingPolicy: "sticky-quota",
			requestsPerRotation: 0,
			rotateOnQuotaDrop: 0,
			quotaPollIntervalMs: 900000,
			accounts: ["pro", "free"].map((tier, i) => ({
				email: `fresh-${i}@example.com`,
				refreshToken: `rt${i}`,
				projectId: `p${i}`,
				tier,
				provider: ANTIGRAVITY_AGY_PROVIDER_ID,
				credentials: [
					{
						provider: ANTIGRAVITY_AGY_PROVIDER_ID,
						providerAccountId: `sub-${i}`,
						refreshToken: `rt${i}`,
					},
				],
			})),
		} as unknown as Config;

		const rotator = new AccountRotator(config) as any;
		rotator.stopQuotaPolling();
		try {
			for (const account of rotator.accounts) {
				account.quota = [
					{
						modelKey: AGY_QUOTA_POOL_CLAUDE,
						displayName: "AGY Claude",
						providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
						percentRemaining: 100,
						resetTime: null,
						timerType: "fresh",
					},
				];
			}
			const picked = rotator.pickBestModelAccount(AGY_QUOTA_POOL_CLAUDE, Date.now(), -1);
			assert.equal(picked?.config.email, "fresh-1@example.com");
		} finally {
			clearTimeout(rotator.stateSaveTimer);
			rotator.stateSaveTimer = null;
		}
	});

	it("probes unverified AGY candidates with sooner weekly resets before falling back to confirmed slower accounts", async () => {
		agyModelCatalog.clearForTest();
		const config = {
			proxyPort: 51200,
			bindHost: "127.0.0.1",
			routingPolicy: "sticky-quota",
			requestsPerRotation: 0,
			rotateOnQuotaDrop: 0,
			quotaPollIntervalMs: 900000,
			accounts: [
				"david@example.com",
				"damier@example.com",
				"tome@example.com",
				"jeisson@example.com",
			].map((email, i) => ({
				email,
				refreshToken: `rt${i}`,
				projectId: `p${i}`,
				tier: "pro",
				provider: ANTIGRAVITY_AGY_PROVIDER_ID,
				credentials: [
					{
						provider: ANTIGRAVITY_AGY_PROVIDER_ID,
						providerAccountId: `sub-${i}`,
						refreshToken: `rt${i}`,
					},
				],
			})),
		} as unknown as Config;

		const rotator = new AccountRotator(config) as any;
		rotator.stopQuotaPolling();
		rotator.modelState.clear();
		rotator.ensureValidToken = async () => {};
		rotator.ensureValidTokenForModel = async () => {};
		rotator.scheduleServeQuotaRefresh = () => {};
		const now = Date.now();
		const isoInHours = (h: number) => new Date(now + h * 3600_000).toISOString();
		const makeGeminiQuota = (pct: number, hours: number) => [
			{
				modelKey: AGY_QUOTA_POOL_GEMINI,
				displayName: "AGY Gemini",
				providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
				percentRemaining: pct,
				resetTime: isoInHours(hours),
				timerType: "7d",
				windows: [
					{
						id: "gemini-weekly",
						window: "weekly",
						label: "Weekly",
						percentRemaining: pct,
						resetTime: isoInHours(hours),
						durationMs: 7 * 24 * 3600_000,
						active: true,
					},
				],
			},
		];

		const makeModelEntry = (id: string) => ({
			id,
			modelEnum: id,
			displayName: id,
			contextWindow: 1_000_000,
			quotaPool: AGY_QUOTA_POOL_GEMINI,
		});

		try {
			// Register global model so resolveRequestPoolKey routes gemini-4-neon-xhigh to agy:gemini.
			agyModelCatalog.updateModels([makeModelEntry("gemini-4-neon-xhigh")]);
			rotator.setAgyModels(["gemini-4-neon-xhigh"]);

			// jeisson (12h): confirmed FALSE (excluded).
			// david (34h): unprobed (null).
			// damier (35h): unprobed (null).
			// tome (96h): confirmed TRUE.
			rotator.accounts[0].quota = makeGeminiQuota(99, 34);
			rotator.accounts[1].quota = makeGeminiQuota(100, 35);
			rotator.accounts[2].quota = makeGeminiQuota(69, 96);
			rotator.accounts[3].quota = makeGeminiQuota(27, 12);

			agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[2]), [
				makeModelEntry("gemini-4-neon-xhigh"),
			]);
			agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[3]), [
				makeModelEntry("gemini-4-hydrogen-high"),
			]);

			const probedEmails: string[] = [];
			rotator.quotaPollingStopped = false;
			rotator.pollAccountQuota = async (acc: any) => {
				probedEmails.push(acc.config.email);
				if (acc.config.email === "david@example.com") {
					// Suppose david lacks neon-xhigh -> must NOT be activated; rotator should probe damier next.
					agyModelCatalog.setAccountModels(getAccountIdentity(acc), [
						makeModelEntry("gemini-4-hydrogen-high"),
					]);
				} else if (acc.config.email === "damier@example.com") {
					agyModelCatalog.setAccountModels(getAccountIdentity(acc), [
						makeModelEntry("gemini-4-neon-xhigh"),
					]);
				}
				return true;
			};

			const picked = await rotator.getActiveAccount(
				"gemini-4-neon-xhigh",
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(picked?.config.email, "damier@example.com");
			assert.deepEqual(probedEmails, ["david@example.com", "damier@example.com"]);
			rotator.finishRequest(picked, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

			// Now verify early-stop: when earliest unprobed confirms TRUE, later unprobed candidates are NOT probed.
			agyModelCatalog.clearForTest();
			agyModelCatalog.updateModels([makeModelEntry("gemini-4-neon-xhigh")]);
			agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[2]), [
				makeModelEntry("gemini-4-neon-xhigh"),
			]);
			agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[3]), [
				makeModelEntry("gemini-4-hydrogen-high"),
			]);
			rotator.modelState.clear();
			rotator.agyOwnershipProbeAttemptedAt = new WeakMap();
			probedEmails.splice(0);
			rotator.pollAccountQuota = async (acc: any) => {
				probedEmails.push(acc.config.email);
				agyModelCatalog.setAccountModels(getAccountIdentity(acc), [
					makeModelEntry("gemini-4-neon-xhigh"),
				]);
				return true;
			};

			const pickedEarly = await rotator.getActiveAccount(
				"gemini-4-neon-xhigh",
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(pickedEarly?.config.email, "david@example.com");
			assert.deepEqual(probedEmails, ["david@example.com"]);
			rotator.finishRequest(pickedEarly, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

			// Zero probes when the already-confirmed account already has the soonest weekly reset.
			probedEmails.splice(0);
			rotator.modelState.clear();
			const pickedNoProbe = await rotator.getActiveAccount(
				"gemini-4-neon-xhigh",
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(pickedNoProbe?.config.email, "david@example.com");
			assert.equal(probedEmails.length, 0);
			rotator.finishRequest(pickedNoProbe, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

			// Transient probe failure falls back to confirmed account without hammering unprobed accounts.
			agyModelCatalog.clearForTest();
			agyModelCatalog.updateModels([makeModelEntry("gemini-4-neon-xhigh")]);
			agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[2]), [
				makeModelEntry("gemini-4-neon-xhigh"),
			]);
			agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[3]), [
				makeModelEntry("gemini-4-hydrogen-high"),
			]);
			rotator.modelState.clear();
			rotator.agyOwnershipProbeAttemptedAt = new WeakMap();
			probedEmails.splice(0);
			rotator.pollAccountQuota = async (acc: any) => {
				probedEmails.push(acc.config.email);
				throw new Error("transient ls error");
			};
			const pickedFallback = await rotator.getActiveAccount(
				"gemini-4-neon-xhigh",
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(pickedFallback?.config.email, "tome@example.com");
			assert.deepEqual(probedEmails, ["david@example.com", "damier@example.com"]);
			rotator.finishRequest(pickedFallback, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);
		} finally {
			rotator.quotaPollingStopped = true;
			agyModelCatalog.clearForTest();
			clearTimeout(rotator.stateSaveTimer);
			rotator.stateSaveTimer = null;
			rotator.clearRequestWaiterWake?.();
		}
	});

	it("yields a pinned untouched fresh AGY pool account to a running weekly-reset account while keeping timed accounts sticky", async () => {
		agyModelCatalog.clearForTest();
		const config = {
			proxyPort: 51200,
			bindHost: "127.0.0.1",
			routingPolicy: "sticky-quota",
			requestsPerRotation: 0,
			rotateOnQuotaDrop: 0,
			quotaPollIntervalMs: 900000,
			accounts: ["laura@example.com", "sophia@example.com"].map((email, i) => ({
				email,
				refreshToken: `rt${i}`,
				projectId: `p${i}`,
				tier: "pro",
				provider: ANTIGRAVITY_AGY_PROVIDER_ID,
				credentials: [
					{
						provider: ANTIGRAVITY_AGY_PROVIDER_ID,
						providerAccountId: `sub-${i}`,
						refreshToken: `rt${i}`,
					},
				],
			})),
		} as unknown as Config;

		const rotator = new AccountRotator(config) as any;
		rotator.stopQuotaPolling();
		rotator.modelState.clear();
		rotator.ensureValidToken = async () => {};
		rotator.ensureValidTokenForModel = async () => {};
		const now = Date.now();
		const isoInHours = (h: number) => new Date(now + h * 3600_000).toISOString();

		try {
			// laura is pinned on agy:claude with an untouched fresh 100% bucket; sophia has 38% resetting in 2h.
			rotator.accounts[0].quota = [
				{
					modelKey: AGY_QUOTA_POOL_CLAUDE,
					displayName: "AGY Claude",
					providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
					percentRemaining: 100,
					resetTime: null,
					timerType: "fresh",
					windows: [
						{ id: "3p-weekly", window: "weekly", label: "Weekly", percentRemaining: 100, resetTime: null, durationMs: 7 * 24 * 3600_000, active: false },
					],
				},
			];
			rotator.accounts[1].quota = [
				{
					modelKey: AGY_QUOTA_POOL_CLAUDE,
					displayName: "AGY Claude",
					providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
					percentRemaining: 38,
					resetTime: isoInHours(2),
					timerType: "7d",
					windows: [
						{ id: "3p-weekly", window: "weekly", label: "Weekly", percentRemaining: 38, resetTime: isoInHours(2), durationMs: 7 * 24 * 3600_000, active: true },
					],
				},
			];
			rotator.modelState.set(AGY_QUOTA_POOL_CLAUDE, {
				activeAccountIndex: 0,
				stickyAccountIndex: 0,
				quotaAtRotationStart: 100,
				requestsOnActiveAccount: 0,
			});

			const first = await rotator.getActiveAccount(
				AGY_QUOTA_POOL_CLAUDE,
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(first?.config.email, "sophia@example.com");
			rotator.finishRequest(first, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);

			// Once an account has a running weekly timer, sticky-quota stays on it even if another account has a sooner reset.
			rotator.accounts[0].quota = [
				{
					modelKey: AGY_QUOTA_POOL_CLAUDE,
					displayName: "AGY Claude",
					providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
					percentRemaining: 80,
					resetTime: isoInHours(1),
					timerType: "7d",
					windows: [
						{ id: "3p-weekly", window: "weekly", label: "Weekly", percentRemaining: 80, resetTime: isoInHours(1), durationMs: 7 * 24 * 3600_000, active: true },
					],
				},
			];
			const stayed = await rotator.getActiveAccount(
				AGY_QUOTA_POOL_CLAUDE,
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(stayed?.config.email, "sophia@example.com");
			rotator.finishRequest(stayed, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);
		} finally {
			agyModelCatalog.clearForTest();
			clearTimeout(rotator.stateSaveTimer);
			rotator.stateSaveTimer = null;
			rotator.clearRequestWaiterWake?.();
		}
	});

	it("concurrently serves hydrogen on primary account and unsupported neon via scoped fallback despite 60s switch cooldown", async () => {
		const config = {
			proxyPort: 51200,
			routingPolicy: "sticky-quota",
			accountSwitchCooldownMs: 60_000,
			maxConcurrentRequestsPerAccount: 1,
			requestsPerRotation: 0,
			rotateOnQuotaDrop: 0,
			quotaPollIntervalMs: 900000,
			accounts: [
				"jeisson@example.com",
				"damier@example.com",
				"tome@example.com",
			].map((email, i) => ({
				email,
				refreshToken: `rt${i}`,
				projectId: `p${i}`,
				tier: "pro",
				provider: ANTIGRAVITY_AGY_PROVIDER_ID,
				credentials: [
					{
						provider: ANTIGRAVITY_AGY_PROVIDER_ID,
						providerAccountId: `sub-${i}`,
						refreshToken: `rt${i}`,
					},
				],
			})),
		} as unknown as Config;

		const rotator = new AccountRotator(config) as any;
		rotator.stopQuotaPolling();
		rotator.modelState.clear();
		rotator.ensureValidToken = async () => {};
		rotator.ensureValidTokenForModel = async () => {};
		rotator.scheduleServeQuotaRefresh = () => {};
		const now = Date.now();
		const isoInHours = (h: number) => new Date(now + h * 3600_000).toISOString();
		const makeGeminiQuota = (pct: number, hours: number) => [
			{
				modelKey: AGY_QUOTA_POOL_GEMINI,
				displayName: "AGY Gemini",
				providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
				percentRemaining: pct,
				resetTime: isoInHours(hours),
				timerType: "7d",
				windows: [
					{
						id: "gemini-weekly",
						window: "weekly",
						label: "Weekly",
						percentRemaining: pct,
						resetTime: isoInHours(hours),
						durationMs: 7 * 24 * 3600_000,
						active: true,
					},
				],
			},
		];
		const makeEntry = (id: string) => ({
			id,
			modelEnum: id,
			displayName: id,
			contextWindow: 1_000_000,
			quotaPool: AGY_QUOTA_POOL_GEMINI,
		});

		try {
			const hydroEntry = makeEntry("gemini-4-hydrogen-xhigh");
			const neonEntry = makeEntry("gemini-4-neon-xhigh");
			agyModelCatalog.updateModels([hydroEntry, neonEntry]);
			// jeisson owns only hydrogen; damier & tome own both hydrogen and neon.
			agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[0]), [hydroEntry]);
			agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[1]), [hydroEntry, neonEntry]);
			agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[2]), [hydroEntry, neonEntry]);

			rotator.accounts[0].quota = makeGeminiQuota(25, 6);
			rotator.accounts[1].quota = makeGeminiQuota(89, 24);
			rotator.accounts[2].quota = makeGeminiQuota(95, 48);

			// 1. Primary hydrogen pins on jeisson (soonest weekly reset).
			const h1 = await rotator.getActiveAccount("gemini-4-hydrogen-xhigh", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(h1?.config.email, "jeisson@example.com");

			// 2. While jeisson is actively running hydrogen AND within 60s switch cooldown,
			//    neon immediately routes to damier without waiting or overwriting agy:gemini primary state.
			const n1 = await rotator.getActiveAccount("gemini-4-neon-xhigh", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(n1?.config.email, "damier@example.com");
			assert.equal(rotator.modelState.get(AGY_QUOTA_POOL_GEMINI)?.activeAccountIndex, 0);

			// 3. Finishing neon on damier must NOT impose 60s switch cooldown back onto jeisson for hydrogen.
			rotator.finishRequest(h1, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);
			rotator.finishRequest(n1, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);
			const h2 = await rotator.getActiveAccount("gemini-4-hydrogen-xhigh", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(h2?.config.email, "jeisson@example.com");

			// 4. A saturated hydrogen queue on jeisson (1/1) must NOT head-of-line block neon on idle damier.
			const hQueued = rotator.getActiveAccount("gemini-4-hydrogen-xhigh", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
			await new Promise((resolve) => setImmediate(resolve));
			const n2 = await rotator.getActiveAccount("gemini-4-neon-xhigh", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(n2?.config.email, "damier@example.com");

			// Poll targets include both active primary (jeisson) and active fallback (damier).
			const pollTargets = rotator.getActiveAgyPollTargets(Date.now());
			assert.ok(pollTargets?.has(rotator.accounts[0]));
			assert.ok(pollTargets?.has(rotator.accounts[1]));

			// Finish active hydrogen so queued h3 drains cleanly onto jeisson.
			rotator.finishRequest(h2, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);
			const h3 = await hQueued;
			assert.equal(h3?.config.email, "jeisson@example.com");
			rotator.finishRequest(h3, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

			// 5. Fallback exhaustion respects 60s switch cooldown between neon-capable fallback accounts (damier -> tome)
			//    without polluting jeisson's hydrogen activity.
			rotator.finishRequest(n2, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);
			rotator.markExhausted(rotator.accounts[1], "gemini-4-neon-xhigh", 3600_000, "Quota reached", {
				providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
				zeroQuotaDisplay: true,
			});
			const blockedNeon = await rotator.rotateToNext("gemini-4-neon-xhigh", rotator.accounts[1], ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(blockedNeon, null);
			assert.equal(rotator.hasPendingSwitchCooldown("gemini-4-neon-xhigh", ANTIGRAVITY_AGY_PROVIDER_ID), true);

			const h4 = await rotator.getActiveAccount("gemini-4-hydrogen-xhigh", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(h4?.config.email, "jeisson@example.com");
			rotator.finishRequest(h4, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

			// 6. After 61s on neon's fallback scope, neon switches cleanly to tome while jeisson stays active for hydrogen.
			const neonSwitchKey = `${AGY_QUOTA_POOL_GEMINI}::model:gemini-4-neon-xhigh`;
			const neonActivity = rotator.lastProviderActivity.get(neonSwitchKey);
			assert.ok(neonActivity);
			rotator.lastProviderActivity.set(neonSwitchKey, { ...neonActivity, at: Date.now() - 61_000 });
			const n3 = await rotator.getActiveAccount("gemini-4-neon-xhigh", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(n3?.config.email, "tome@example.com");
			rotator.finishRequest(n3, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);
			assert.equal(rotator.modelState.get(AGY_QUOTA_POOL_GEMINI)?.activeAccountIndex, 0);
		} finally {
			agyModelCatalog.clearForTest();
			clearTimeout(rotator.stateSaveTimer);
			rotator.stateSaveTimer = null;
			rotator.clearRequestWaiterWake?.();
		}
	});
});
