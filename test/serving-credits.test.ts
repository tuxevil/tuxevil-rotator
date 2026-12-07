import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AccountRotator } from "../src/rotator.js";
import type { AccountStatus, ModelQuota } from "../src/types.js";
import {
  buildServingCreditsSnapshot,
  serveServingCreditsApi,
} from "../src/serving-credits.js";

function makeQuota(
  modelKey: string,
  percentRemaining: number,
  resetTime: string | null = null,
): ModelQuota {
  return {
    modelKey,
    displayName: modelKey,
    percentRemaining,
    resetTime,
    timerType: resetTime ? "5h" : "fresh",
  };
}

function makeAccount(overrides: Partial<AccountStatus> = {}): AccountStatus {
  return {
    id: "acc-1",
    email: "serving@example.com",
    provider: "antigravity-agy",
    label: "serving@example.com",
    status: "active",
    activeForModels: ["agy:gemini"],
    requestsSinceRotation: 5,
    totalRequests: 20,
    dailyRequestCount: 10,
    dailyAccountStopRequests: 350,
    dailyProjectRequestCount: 10,
    dailyProjectStopRequests: 1200,
    cooldownsByModel: {},
    lastUsed: 1_700_000_000_000,
    lastError: null,
    consecutiveErrors: 0,
    hasValidToken: true,
    quota: [
      makeQuota("agy:gemini", 82, "2026-12-07T02:04:55Z"),
      makeQuota("agy:claude", 100, null),
    ],
    inFlightRequests: 0,
    inFlightByModel: {},
    proDetected: false,
    tier: "free",
    healthScore: 100,
    tokenBucket: { enabled: false, tokens: 10, capacity: 10, nextRefillInMs: 0 },
    allowFreshWindowStartsOverride: false,
    effectiveFreshWindowStartsAllowed: true,
    ...overrides,
  };
}

function makeRotator(accounts: AccountStatus[]): AccountRotator {
  return {
    getStatus: () => ({
      accounts,
      activeAccounts: Object.fromEntries(
        accounts.flatMap((a) => a.activeForModels.map((m) => [m, a.email])),
      ),
    }),
    resolveQuotaModelKeyForDisplay: (model: string) =>
      model.toLowerCase().includes("claude") ? "agy:claude" : "agy:gemini",
  } as unknown as AccountRotator;
}

describe("serving credits endpoint", () => {
  it("reports credits, total, and used only for the currently serving account", () => {
    const idleClaude = makeAccount({
      id: "acc-claude",
      email: "claude-idle@example.com",
      activeForModels: ["agy:claude"],
      lastUsed: 0,
      quota: [makeQuota("agy:claude", 97, "2026-12-07T02:23:08Z")],
    });
    const activeGemini = makeAccount({
      id: "acc-gemini",
      email: "gemini-serving@example.com",
      activeForModels: ["agy:gemini"],
      lastUsed: 1_796_598_722_349,
      quota: [
        makeQuota("agy:gemini", 82, "2026-12-07T02:04:55Z"),
        makeQuota("agy:claude", 100, null),
      ],
    });
    const standby = makeAccount({
      id: "acc-standby",
      email: "standby@example.com",
      status: "ready",
      activeForModels: [],
      lastUsed: 0,
      quota: [makeQuota("agy:gemini", 100, null)],
    });

    const rotator = makeRotator([idleClaude, activeGemini, standby]);
    const snapshot = buildServingCreditsSnapshot(rotator);

    assert.equal(snapshot.credits, 82);
    assert.equal(snapshot.total, 100);
    assert.equal(snapshot.used, 18);
    assert.equal(snapshot.account, "gemini-serving@example.com");
    assert.equal(snapshot.pool, "agy:gemini");
    assert.equal(snapshot.resetTime, "2026-12-07T02:04:55Z");
    assert.equal(snapshot.pools.length, 1);
  });

  it("supports filtering by explicit pool or model query param over HTTP", async () => {
    const claudeAccount = makeAccount({
      id: "acc-claude",
      email: "claude-serving@example.com",
      activeForModels: ["agy:claude"],
      lastUsed: 100,
      quota: [makeQuota("agy:claude", 64, "2026-12-07T03:00:00Z")],
    });
    const geminiAccount = makeAccount({
      id: "acc-gemini",
      email: "gemini-serving@example.com",
      activeForModels: ["agy:gemini"],
      lastUsed: 999_999,
      quota: [makeQuota("agy:gemini", 82, "2026-12-07T02:04:55Z")],
    });
    const rotator = makeRotator([claudeAccount, geminiAccount]);
    const server = createServer((req, res) => {
      void serveServingCreditsApi(req, res, rotator);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    try {
      const defaultRes = await fetch(`http://127.0.0.1:${address.port}/v1/credits`);
      assert.equal(defaultRes.status, 200);
      const defaultJson = (await defaultRes.json()) as {
        credits: number;
        total: number;
        used: number;
        account: string;
        pool: string;
      };
      assert.equal(defaultJson.credits, 82);
      assert.equal(defaultJson.total, 100);
      assert.equal(defaultJson.used, 18);
      assert.equal(defaultJson.account, "gemini-serving@example.com");
      assert.equal(defaultJson.pool, "agy:gemini");

      const claudeRes = await fetch(
        `http://127.0.0.1:${address.port}/v1/credits?model=claude-opus-5-5`,
      );
      assert.equal(claudeRes.status, 200);
      const claudeJson = (await claudeRes.json()) as {
        credits: number;
        total: number;
        used: number;
        account: string;
        pool: string;
      };
      assert.equal(claudeJson.credits, 64);
      assert.equal(claudeJson.total, 100);
      assert.equal(claudeJson.used, 36);
      assert.equal(claudeJson.account, "claude-serving@example.com");
      assert.equal(claudeJson.pool, "agy:claude");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("hides account email and enforces Virtual Key model scope even when pool/model is requested", () => {
    const claudeAccount = makeAccount({
      id: "acc-claude",
      email: "private-claude@example.com",
      activeForModels: ["agy:claude"],
      lastUsed: 200,
      quota: [makeQuota("agy:claude", 64, "2026-12-07T03:00:00Z")],
    });
    const geminiAccount = makeAccount({
      id: "acc-gemini",
      email: "private-gemini@example.com",
      activeForModels: ["agy:gemini"],
      lastUsed: 999_999,
      quota: [makeQuota("agy:gemini", 82, "2026-12-07T02:04:55Z")],
    });
    const rotator = makeRotator([claudeAccount, geminiAccount]);
    const geminiOnlyKey = {
      tokenHash: "hash-1",
      keyName: "gemini-key",
      keyAlias: "rk-gem...",
      createdAt: "2026-12-07T00:00:00Z",
      blocked: false,
      models: ["gemini-2.5-pro"],
    };

    // In-scope request omits upstream account email
    const allowed = buildServingCreditsSnapshot(rotator, {
      requestedPool: "agy:gemini",
      key: geminiOnlyKey,
    });
    assert.equal(allowed.account, null);
    assert.equal(allowed.pool, "agy:gemini");
    assert.equal(allowed.credits, 82);

    // Out-of-scope explicit pool must NOT return claude quota or leak account
    const denied = buildServingCreditsSnapshot(rotator, {
      requestedPool: "agy:claude",
      key: geminiOnlyKey,
    });
    assert.equal(denied.account, null);
    assert.equal(denied.pool, null);
    assert.deepEqual(denied.pools, []);
    assert.equal(denied.credits, 0);

    // Default request with key scoped to non-existent provider must NOT fall back to out-of-scope accounts
    const codexOnlyKey = {
      ...geminiOnlyKey,
      keyName: "codex-key",
      models: ["gpt-5.4-codex"],
    };
    const noMatch = buildServingCreditsSnapshot(rotator, { key: codexOnlyKey });
    assert.equal(noMatch.account, null);
    assert.equal(noMatch.pool, null);
    assert.deepEqual(noMatch.pools, []);
  });
});
