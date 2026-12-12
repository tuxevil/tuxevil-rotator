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
const { AGY_QUOTA_POOL_CLAUDE, AGY_QUOTA_POOL_GEMINI } = await import(
	"../src/providers/antigravity-agy/catalog.js"
);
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
});
