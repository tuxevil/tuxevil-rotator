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
});
