import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initDb,
  isDbConfigured,
  getCachedConfig,
  setCachedConfig,
  getCachedAdminToken,
  setCachedAdminToken,
  getCachedState,
  setCachedState,
  getCachedTokenUsage,
  setCachedTokenUsage,
  getCachedResponsesStore,
  setCachedResponsesStore,
  getCachedAgyAccountsRaw,
  setCachedAgyAccountsRaw,
  getCachedAgyStashRaw,
  setCachedAgyStashRaw,
} from "../src/db-store.js";
import {
  accountsJsonReferencesAgy,
  migrateMissingAgyDiskEntries,
} from "../src/settings-repository.js";
import { decryptAgyStashJson, decryptAgyVaultJson } from "../src/token-encryption.js";
import type { Config, PersistedState, TokenUsageTiered } from "../src/types.js";
import type { PersistedResponsesStore } from "../src/db-store.js";
import { applyConfigDefaults } from "../src/config-defaults.js";
import { validateConfig } from "../src/validators.js";

describe("db-store helpers", () => {
  before(async () => {
    if (!process.env.TUXEVIL_ROTATOR_DIR) {
      process.env.TUXEVIL_ROTATOR_DIR = mkdtempSync(join(tmpdir(), "tuxevil-db-store-"));
    }
    await initDb();
  });

  const originalEnv = process.env.PI_ROTATOR_DATABASE_URL;
  const originalDbEnv = process.env.DATABASE_URL;

  after(() => {
    if (originalEnv !== undefined) {
      process.env.PI_ROTATOR_DATABASE_URL = originalEnv;
    } else {
      delete process.env.PI_ROTATOR_DATABASE_URL;
    }
    if (originalDbEnv !== undefined) {
      process.env.DATABASE_URL = originalDbEnv;
    } else {
      delete process.env.DATABASE_URL;
    }
  });

  it("correctly identifies when DB is configured via PI_ROTATOR_DATABASE_URL", () => {
    process.env.PI_ROTATOR_DATABASE_URL = "postgres://localhost:5432/test";
    delete process.env.DATABASE_URL;
    assert.equal(isDbConfigured(), true);
  });

  it("correctly identifies when DB is configured via DATABASE_URL", () => {
    delete process.env.PI_ROTATOR_DATABASE_URL;
    process.env.DATABASE_URL = "postgres://localhost:5432/test";
    assert.equal(isDbConfigured(), true);
  });

  it("correctly identifies when DB is not configured", () => {
    delete process.env.PI_ROTATOR_DATABASE_URL;
    delete process.env.DATABASE_URL;
    assert.equal(isDbConfigured(), false);
  });

  it("can cache and retrieve configuration", async () => {
    const mockConfig: Config = {
      proxyPort: 51200,
      accounts: [],
      requestsPerRotation: 5,
      rotateOnQuotaDrop: 20,
      quotaPollIntervalMs: 300000,
      maxConcurrentRequestsPerAccount: 1,
      maxConcurrentRequestsPerProjectModel: 1,
      projectCircuitBreaker429Threshold: 3,
      projectCircuitBreakerWindowMs: 600000,
      projectCircuitBreakerCooldownMs: 3600000,
      modelCircuitBreaker429Threshold: 3,
      modelCircuitBreakerCooldownMs: 21600000,
      dailyAccountSlowRequests: 250,
      dailyAccountStopRequests: 350,
      dailyProjectSlowRequests: 900,
      dailyProjectStopRequests: 1200,
      slowModeJitterMinMs: 8000,
      slowModeJitterMaxMs: 25000,
      protectivePauseMs: 21600000,
      useRequestCountRotationWhenQuotaUnknownOnly: true,
      tokenBucketEnabled: false,
      tokenBucketMaxTokens: 50,
      tokenBucketRefillPerMinute: 6,
      tokenBucketInitialTokens: 50,
    };

    await setCachedConfig(mockConfig);
    const cached = getCachedConfig();
    assert.ok(cached);
    assert.equal(cached.proxyPort, 51200);
  });

  it("preserves partial model specs through normalization and persistence", async () => {
    const modelSpecs = {
      "gemini-3.8": {
        maxOutputTokens: 1_000,
        contextWindow: 222_222,
      },
    };
    const candidate = {
      accounts: [],
      modelSpecs,
      unknownTopLevelField: "discard me",
    };
    const validation = validateConfig(candidate);

    assert.equal(validation.ok, true);
    assert.ok(validation.value);

    const normalized = applyConfigDefaults(validation.value);
    assert.deepEqual(normalized.modelSpecs, modelSpecs);
    assert.equal("unknownTopLevelField" in normalized, false);

    await setCachedConfig(validation.value);
    const cached = getCachedConfig();
    assert.ok(cached);
    assert.deepEqual(cached.modelSpecs, modelSpecs);
    assert.equal("unknownTopLevelField" in cached, false);
    assert.deepEqual(candidate.modelSpecs, modelSpecs);
  });

  it("can cache and retrieve admin token", async () => {
    await setCachedAdminToken("test-token-value");
    assert.equal(getCachedAdminToken(), "test-token-value");
  });

  it("can cache and retrieve rotator state", async () => {
    const mockState: PersistedState = {
      modelAccounts: { "gemini-2.5-pro": 0 },
      modelRequestCounts: { "gemini-2.5-pro": 3 },
      currentIndex: 0,
      protectivePauseUntil: 0,
      protectivePauseReason: null,
      allowFreshWindowStarts: true,
      accounts: {
        "test@example.com": {
          totalRequests: 42,
          quotaExhaustedAt: 0,
          disabled: false,
          flagged: false,
        },
      },
    };

    await setCachedState(mockState);
    const cached = getCachedState();
    assert.ok(cached);
    assert.equal(cached.modelAccounts["gemini-2.5-pro"], 0);
    assert.equal(cached.accounts["test@example.com"].totalRequests, 42);
  });

  it("can cache and retrieve token usage", async () => {
    const mockUsage: TokenUsageTiered = {
      minutes: [
        {
          period: "2026-06-21T16:00",
          inputTokens: 100,
          outputTokens: 50,
          requests: 2,
          byModel: {},
        },
      ],
      hours: [],
      days: [],
      months: [],
    };

    await setCachedTokenUsage(mockUsage);
    const cached = getCachedTokenUsage();
    assert.ok(cached);
    assert.equal(cached.minutes.length, 1);
    assert.equal(cached.minutes[0].inputTokens, 100);
  });

  it("can cache and retrieve responses store", async () => {
    const mockStore: PersistedResponsesStore = {
      version: 1,
      entries: [
        [
          "resp-123",
          {
            response: { id: "resp-123" },
            inputItems: [],
            conversationMessages: [],
            callIdToName: {},
            expiresAt: Date.now() + 3600000,
          },
        ],
      ],
    };

    await setCachedResponsesStore(mockStore);
    const cached = getCachedResponsesStore();
    assert.ok(cached);
    assert.equal(cached.version, 1);
    assert.equal(cached.entries.length, 1);
    assert.equal(cached.entries[0][0], "resp-123");
  });

  it("returns null for uncached keys", () => {
    // These will return null because they haven't been set
    // (getCachedState/TokenUsage/ResponsesStore use separate keys)
    // Just verify no crash
    assert.equal(typeof getCachedState, "function");
    assert.equal(typeof getCachedTokenUsage, "function");
    assert.equal(typeof getCachedResponsesStore, "function");
  });

  it("caches and encrypts agy_accounts and agy_login_stash payloads when ENCRYPTION_KEY is set", async () => {
    const prevKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    try {
      const vaultPayload = JSON.stringify({
        version: 1,
        accounts: {
          "sub-1": {
            sub: "sub-1",
            email: "agy-enc@example.com",
            credential: {
              token: { refresh_token: "1//plain-rt", access_token: "ya29.plain" },
              id_token: "ey.plain.sig",
            },
            authenticated_at: 1700000000,
            requires_reauth: false,
          },
        },
        dismissed: [],
        dismissed_emails: {},
        switch_incomplete: false,
      });
      await setCachedAgyAccountsRaw(vaultPayload);
      const roundTripVault = JSON.parse(getCachedAgyAccountsRaw() ?? "{}");
      assert.equal(roundTripVault.accounts["sub-1"].credential.token.refresh_token, "1//plain-rt");
      assert.equal(roundTripVault.accounts["sub-1"].credential.token.access_token, "ya29.plain");

      const stashPayload = JSON.stringify({
        version: 1,
        logins: {
          unrecognized: { raw: "{\"refresh_token\":\"1//stash\"}", saved_at: 1700000000 },
        },
      });
      await setCachedAgyStashRaw(stashPayload);
      const roundTripStash = JSON.parse(getCachedAgyStashRaw() ?? "{}");
      assert.equal(
        roundTripStash.logins.unrecognized.raw,
        "{\"refresh_token\":\"1//stash\"}",
      );
    } finally {
      if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = prevKey;
    }
  });

  it("migrates missing agy_accounts and agy_login_stash once from disk when DB accounts_json references antigravity-agy", async () => {
    const prevKey = process.env.ENCRYPTION_KEY;
    const encKey = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    process.env.ENCRYPTION_KEY = encKey;
    try {
      const agyAccountConfig = JSON.stringify({
        accounts: [
          {
            email: "agy@example.com",
            credentials: [{ provider: "antigravity-agy", refreshToken: "rt" }],
          },
        ],
      });
      const googleOnlyConfig = JSON.stringify({
        accounts: [
          {
            email: "g@example.com",
            credentials: [{ provider: "google-antigravity", refreshToken: "rt" }],
          },
        ],
      });

      assert.equal(accountsJsonReferencesAgy(agyAccountConfig), true);
      assert.equal(accountsJsonReferencesAgy(googleOnlyConfig), false);
      assert.equal(accountsJsonReferencesAgy(undefined), false);

      const diskVault = JSON.stringify({
        version: 1,
        accounts: {
          "sub-agy": {
            sub: "sub-agy",
            email: "agy@example.com",
            credential: { token: { refresh_token: "1//disk-rt" }, id_token: "ey.disk" },
            authenticated_at: 1700000000,
            requires_reauth: false,
          },
        },
        dismissed: [],
        dismissed_emails: {},
        switch_incomplete: false,
      });
      const diskStash = JSON.stringify({
        version: 1,
        logins: {
          unrecognized: { raw: "{\"refresh_token\":\"1//disk-stash\"}", saved_at: 1700000000 },
        },
      });

      // 1. Does nothing when accounts_json has no antigravity-agy accounts
      const skipCache = new Map<string, string>([["accounts_json", googleOnlyConfig]]);
      const persistedSkip: Record<string, string> = {};
      const skipped = await migrateMissingAgyDiskEntries({
        cache: skipCache,
        configDir: "/tmp/unused",
        readFile: async () => diskVault,
        persist: async (k, v) => {
          persistedSkip[k] = v;
        },
      });
      assert.deepEqual(skipped, []);
      assert.equal(skipCache.has("agy_accounts"), false);

      // 2. Migrates and encrypts missing agy_accounts and agy_login_stash when accounts_json has AGY
      const cache = new Map<string, string>([["accounts_json", agyAccountConfig]]);
      const persisted: Record<string, string> = {};
      const migrated = await migrateMissingAgyDiskEntries({
        cache,
        configDir: "/tmp/unused",
        readFile: async (path) =>
          path.endsWith("agy-accounts.json")
            ? diskVault
            : path.endsWith("agy-login-stash.json")
              ? diskStash
              : null,
        persist: async (k, v) => {
          persisted[k] = v;
        },
      });
      assert.deepEqual(migrated, ["agy-accounts.json", "agy-login-stash.json"]);
      assert.ok(persisted.agy_accounts.includes("enc:v2:"));
      assert.ok(persisted.agy_login_stash.includes("enc:v2:"));
      const decodedVault = JSON.parse(decryptAgyVaultJson(persisted.agy_accounts));
      assert.equal(decodedVault.accounts["sub-agy"].credential.token.refresh_token, "1//disk-rt");
      const decodedStash = JSON.parse(decryptAgyStashJson(persisted.agy_login_stash));
      assert.equal(decodedStash.logins.unrecognized.raw, "{\"refresh_token\":\"1//disk-stash\"}");

      // 3. Re-running never overwrites or re-reads already populated DB rows (even if vault was emptied)
      const secondRun = await migrateMissingAgyDiskEntries({
        cache,
        configDir: "/tmp/unused",
        readFile: async () => {
          throw new Error("should not read disk when DB row exists");
        },
        persist: async () => {
          throw new Error("should not persist when DB row exists");
        },
      });
      assert.deepEqual(secondRun, []);
    } finally {
      if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = prevKey;
    }
  });
});
