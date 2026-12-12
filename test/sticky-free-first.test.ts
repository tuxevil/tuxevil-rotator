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

	it("shares one sticky account across antigravity-agy pools without hitting switch cooldown or polling idle accounts", async () => {
		const config = {
			proxyPort: 51200,
			bindHost: "127.0.0.1",
			routingPolicy: "sticky-quota",
			accountSwitchCooldownMs: 60_000,
			requestsPerRotation: 0,
			rotateOnQuotaDrop: 0,
			quotaPollIntervalMs: 900000,
			accounts: [0, 1].map((i) => ({
				email: `agy${i}@example.com`,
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
		rotator.ensureValidToken = async () => {};
		rotator.ensureValidTokenForModel = async () => {};
		try {
			for (const account of rotator.accounts) {
				account.quota = [
					{
						modelKey: AGY_QUOTA_POOL_GEMINI,
						displayName: "AGY Gemini",
						providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
						percentRemaining: 80,
						resetTime: null,
						timerType: "5h",
					},
					{
						modelKey: AGY_QUOTA_POOL_CLAUDE,
						displayName: "AGY Claude",
						providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
						percentRemaining: 80,
						resetTime: null,
						timerType: "7d",
					},
				];
			}

			const gem = await rotator.getActiveAccount(
				AGY_QUOTA_POOL_GEMINI,
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(gem?.config.email, "agy0@example.com");
			rotator.finishRequest(gem, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

			// Even if modelState previously pointed agy:claude at account 1, the shared AGY
			// sticky pin converges it onto account 0 without triggering the 60s switch cooldown.
			rotator.modelState.set(AGY_QUOTA_POOL_CLAUDE, {
				activeAccountIndex: 1,
				stickyAccountIndex: 1,
				quotaAtRotationStart: 80,
				requestsOnActiveAccount: 0,
			});

			const cla = await rotator.getActiveAccount(
				AGY_QUOTA_POOL_CLAUDE,
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(cla?.config.email, "agy0@example.com");
			assert.equal(rotator.modelState.get(AGY_QUOTA_POOL_CLAUDE)?.activeAccountIndex, 0);
			rotator.finishRequest(cla, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);

			const targets = rotator.getActiveAgyPollTargets() as Set<any>;
			assert.deepEqual(
				Array.from(targets, (acc) => acc.config.email),
				["agy0@example.com"],
				"idle second AGY account must not be polled when shared account serves both pools",
			);
		} finally {
			clearTimeout(rotator.stateSaveTimer);
			rotator.stateSaveTimer = null;
			rotator.clearRequestWaiterWake?.();
		}
	});

	it("converges agy:claude onto the replacement account after agy:gemini moves the shared AGY pin", async () => {
		const config = {
			proxyPort: 51200,
			bindHost: "127.0.0.1",
			routingPolicy: "sticky-quota",
			requestsPerRotation: 0,
			rotateOnQuotaDrop: 0,
			quotaPollIntervalMs: 900000,
			accounts: [0, 1].map((i) => ({
				email: `agy${i}@example.com`,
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
		rotator.ensureValidToken = async () => {};
		rotator.ensureValidTokenForModel = async () => {};
		try {
			for (const account of rotator.accounts) {
				account.quota = [
					{
						modelKey: AGY_QUOTA_POOL_GEMINI,
						displayName: "AGY Gemini",
						providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
						percentRemaining: 80,
						resetTime: null,
						timerType: "5h",
					},
					{
						modelKey: AGY_QUOTA_POOL_CLAUDE,
						displayName: "AGY Claude",
						providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
						percentRemaining: 80,
						resetTime: null,
						timerType: "7d",
					},
				];
			}

			const gem0 = await rotator.getActiveAccount(
				AGY_QUOTA_POOL_GEMINI,
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(gem0?.config.email, "agy0@example.com");
			rotator.finishRequest(gem0, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

			const cla0 = await rotator.getActiveAccount(
				AGY_QUOTA_POOL_CLAUDE,
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(cla0?.config.email, "agy0@example.com");
			rotator.finishRequest(cla0, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);

			// Exhaust agy:gemini on account 0 while agy:claude still has 80% on account 0.
			rotator.accounts[0].quota[0].percentRemaining = 0;

			const gem1 = await rotator.getActiveAccount(
				AGY_QUOTA_POOL_GEMINI,
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(gem1?.config.email, "agy1@example.com");
			rotator.finishRequest(gem1, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

			const cla1 = await rotator.getActiveAccount(
				AGY_QUOTA_POOL_CLAUDE,
				undefined,
				ANTIGRAVITY_AGY_PROVIDER_ID,
			);
			assert.equal(cla1?.config.email, "agy1@example.com");
			assert.equal(rotator.modelState.get(AGY_QUOTA_POOL_CLAUDE)?.activeAccountIndex, 1);
			rotator.finishRequest(cla1, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);
		} finally {
			clearTimeout(rotator.stateSaveTimer);
			rotator.stateSaveTimer = null;
			rotator.clearRequestWaiterWake?.();
		}
	});
});
