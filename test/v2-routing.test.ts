import { describe, it, before, after, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountRuntime, Config } from "../src/types.js";
import { setAntigravityAccountCatalogsForTest, setAntigravityModelsForTest } from "./fixtures/antigravity-catalog.js";

const savedEnv = {
  TUXEVIL_ROTATOR_DIR: process.env.TUXEVIL_ROTATOR_DIR,
  PI_ROTATOR_DIR: process.env.PI_ROTATOR_DIR,
  DATABASE_URL: process.env.DATABASE_URL,
  TUXEVIL_ROTATOR_DATABASE_URL: process.env.TUXEVIL_ROTATOR_DATABASE_URL,
  PI_ROTATOR_DATABASE_URL: process.env.PI_ROTATOR_DATABASE_URL,
  TUXEVIL_ROTATOR_GOOGLE_KICKSTART: process.env.TUXEVIL_ROTATOR_GOOGLE_KICKSTART,
};
const testDir = mkdtempSync(join(tmpdir(), "tuxevil-v2-routing-"));
// Kickstart cases here exercise the mechanics, so Google kickstarts are opted in.
process.env.TUXEVIL_ROTATOR_GOOGLE_KICKSTART = "true";
process.env.TUXEVIL_ROTATOR_DIR = testDir;
process.env.PI_ROTATOR_DIR = testDir;
delete process.env.DATABASE_URL;
delete process.env.TUXEVIL_ROTATOR_DATABASE_URL;
delete process.env.PI_ROTATOR_DATABASE_URL;

// These modules resolve their config paths during import, so load them only
// after the isolated test directory has been selected above.
const { AccountRotator } = await import("../src/rotator.js");
const { dynamicCatalog } = await import("../src/providers/google-antigravity/dynamic-catalog.js");
const { getAccountIdentity } = await import("../src/account-identity.js");
const { initDb, closeDb } = await import("../src/db-store.js");
const { setPersistedAdminToken } = await import("../src/admin-auth.js");
const { getProviderAdapter } = await import("../src/providers/registry.js");
const { clearCodexQuotaCache, CODEX_UNSTARTED_TIMER_THRESHOLD_SECONDS } = await import("../src/providers/openai-codex/quota.js");
const { providerAdapterForModel, withRotation } = await import("../src/proxy.js");
const { ANTIGRAVITY_ENDPOINTS } = await import("../src/types.js");

function makeConfig(): Config {
  return {
    proxyPort: 51200,
    bindHost: "0.0.0.0",
    routingPolicy: "timer-first",
    requestsPerRotation: 5,
    rotateOnQuotaDrop: 20,
    quotaPollIntervalMs: 300000,
    accounts: [
      {
        email: "a@example.com",
        refreshToken: "a",
        projectId: "pa",
        tier: "free",
      },
      {
        email: "b@example.com",
        refreshToken: "b",
        projectId: "pb",
        tier: "ultra",
      },
    ],
    tokenBucketEnabled: false,
    tokenBucketMaxTokens: 5,
    tokenBucketRefillPerMinute: 1,
    tokenBucketInitialTokens: 5,
  };
}

function advertiseGoogleModelForRotator(rotator: any, model = "gemini-3.1-pro"): void {
  const accountIds = rotator.accounts
    .filter((account: any) => account.config.credentials?.some(
      (credential: any) => credential.provider === "google-antigravity",
    ))
    .map((account: any) => getAccountIdentity(account));
  setAntigravityModelsForTest([model], accountIds);
}

describe("v2 routing and status", () => {
  beforeEach(() => {
    dynamicCatalog.reset();
    const snapshot = {
      models: Object.fromEntries([
        "gemini-3.1-pro",
        "gemini-3-flash",
        "gemini-3.8-flash-high",
        "claude-opus-4-6-thinking",
      ].map((id) => [id, { quotaInfo: { remainingFraction: 1 } }])),
    };
    const accountIds = makeConfig().accounts!.map((account) => getAccountIdentity(account));
    for (const accountId of accountIds) {
      dynamicCatalog.updateFromEndpointResponse(snapshot, accountId);
    }
  });

  it("enforces Antigravity paid model access for direct admission and rotation", async () => {
    const config = makeConfig();
    config.accounts![1].tier = "pro";
    const ids = config.accounts!.map(getAccountIdentity);
    const models = ["claude-sonnet-5-5-medium", "claude-opus-5-5-high", "gemini-4-argon-high"];
    // Live Free catalogs do not advertise paid models; the catalog decides access.
    setAntigravityAccountCatalogsForTest([[ids[0], ["gemini-3.8-flash-high", "gemini-4-argon-disabled"]], [ids[1], models]]);
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.ensureValidTokenForProvider = async () => {};
    for (const model of models) {
      const account = await rotator.getActiveAccount(model, undefined, "google-antigravity");
      assert.equal(account?.config.email, "b@example.com", model);
      rotator.finishRequest(account, model, "google-antigravity");
      assert.equal(await rotator.rotateToNext(model, account, "google-antigravity"), null, model);
    }
  });

  it("calculates retry time using only accounts eligible for the selected model", () => {
    const config = makeConfig();
    config.accounts![1].tier = "pro";
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    const model = "claude-sonnet-5-5-medium";
    const [freeId, proId] = rotator.accounts.map((a: any) => getAccountIdentity(a.config));
    setAntigravityAccountCatalogsForTest([[freeId, ["gemini-3.8-flash-high"]], [proId, [model]]]);
    const poolKey = rotator.resolveRequestPoolKey(model, "google-antigravity");
    const key = rotator.resolveQuotaStateKey(poolKey);
    const now = Date.now();
    rotator.accounts[0].cooldownsByModel[key] = now + 60_000;
    rotator.accounts[1].cooldownsByModel[key] = now + 600_000;
    const delay = rotator.getRetryAfterMs(model, "google-antigravity");
    assert.ok(delay > 590_000 && delay <= 600_000, `expected Pro cooldown, got ${delay}`);
  });

  it("enforces Codex plan eligibility for direct admission and retry rotation", async () => {
    const { accessEvidenceStore } = await import("../src/access-evidence.js");
    const config = makeConfig();
    config.accounts = ["free", "paid"].map((name) => ({
      email: `${name}-codex@example.com`,
      credentials: [{ provider: "openai-codex", refreshToken: name, providerAccountId: name }],
    }));
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.setCodexModels(["gpt-6.1-terra", "gpt-6-luna"]);
    rotator.ensureValidTokenForProvider = async () => {};
    accessEvidenceStore().declarePlan(rotator.accounts[0].config, "openai-codex", "free");
    accessEvidenceStore().declarePlan(rotator.accounts[1].config, "openai-codex", "plus");
    const paid = await rotator.getActiveAccount("gpt-6.1-terra", undefined, "openai-codex");
    assert.equal(paid?.config.email, "paid-codex@example.com");
    rotator.finishRequest(paid, "gpt-6.1-terra", "openai-codex");
    assert.equal(await rotator.rotateToNext("gpt-6.1-terra", paid, "openai-codex"), null);
    const free = await rotator.rotateToNext("gpt-6-luna", paid, "openai-codex");
    assert.equal(free?.config.email, "free-codex@example.com");
  });

  it("merges different account catalogs without losing models or discovered metadata", async () => {
    const { getCodexModel, setDiscoveredCodexModels } = await import("../src/providers/openai-codex/catalog.js");
    const config = makeConfig();
    config.accounts = ["free", "paid", "broken", "other"].map((id) => ({
      email: `${id}@example.com`,
      credentials: [{ provider: "openai-codex", refreshToken: id }],
    }));
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    for (const account of rotator.accounts) {
      account.providerTokens = { "openai-codex": { accessToken: account.config.email.split("@")[0], tokenExpires: Date.now() + 60_000 } };
    }
    rotator.ensureValidTokenForProvider = async (account: { config: { email: string } }) => {
      if (account.config.email.startsWith("broken")) throw new Error("invalid credential");
    };
    const originalFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      const token = new Headers(init?.headers).get("authorization")!;
      requested.push(token);
      return Response.json({ models: token === "Bearer paid"
        ? [{ slug: "gpt-6.1-sol", context_window: 500_000 }, { slug: "gpt-6-sol", context_window: 800_000 }]
        : token === "Bearer other"
          ? [{ slug: "gpt-7-codex", context_window: 700_000 }]
          : [{ slug: "gpt-6-luna", context_window: 272_000 }],
      });
    }) as typeof fetch;
    try {
      await rotator.primeCodexCatalog();
      assert.equal(requested.length, 3, "failed token refresh does not prevent other discoveries");
      for (const model of ["gpt-6.1-sol", "gpt-7-codex", "gpt-6-luna"]) {
        assert.ok(rotator.getCodexModels().includes(model));
        assert.equal(getCodexModel(model)?.source, "discovered");
        assert.equal(providerAdapterForModel(rotator.accounts[0], model, rotator).id, "openai-codex");
      }
      assert.equal(getCodexModel("gpt-6-sol")?.contextWindow, 800_000);
    } finally {
      globalThis.fetch = originalFetch;
      setDiscoveredCodexModels([]);
    }
  });

  it("refreshes the Codex catalog during quota polling and coalesces concurrent discovery", async () => {
    const { setDiscoveredCodexModels } = await import("../src/providers/openai-codex/catalog.js");
    const config = makeConfig();
    config.accounts = [{ email: "catalog@example.com", credentials: [{ provider: "openai-codex", refreshToken: "refresh" }] }];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.accounts[0].providerTokens = { "openai-codex": { accessToken: "catalog-token", tokenExpires: Date.now() + 60_000 } };
    rotator.ensureValidTokenForProvider = async () => {};
    rotator.pollAccountQuota = async () => false;
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let model = "gpt-6.1-sol";
    globalThis.fetch = (async () => {
      calls++;
      return Response.json({ models: [{ slug: model, context_window: 500_000 }] });
    }) as typeof fetch;
    try {
      await Promise.all([rotator.primeCodexCatalog(), rotator.primeCodexCatalog()]);
      assert.equal(calls, 1);
      assert.ok(rotator.getCodexModels().includes(model));
      assert.equal(providerAdapterForModel(rotator.accounts[0], model, rotator).id, "openai-codex");
      await rotator.pollAllQuotas();
      assert.equal(calls, 1, "fresh catalogs are cached across quota polls");
      model = "gpt-7.1-sol";
      rotator.lastCodexCatalogFetch = 0;
      await rotator.pollAllQuotas();
      await rotator.codexCatalogFetch;
      assert.equal(calls, 2);
      assert.ok(rotator.getCodexModels().includes(model));
      assert.equal(providerAdapterForModel(rotator.accounts[0], model, rotator).id, "openai-codex");
      rotator.accounts[0].disabledProviders = ["openai-codex"];
      await rotator.primeCodexCatalog();
      assert.equal(calls, 2, "disabled providers are not queried");
    } finally {
      globalThis.fetch = originalFetch;
      setDiscoveredCodexModels([]);
    }
  });

  before(async () => {
    await initDb();
  });

  after(async () => {
    await closeDb();
    rmSync(testDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterEach(() => {
    setPersistedAdminToken(null);
  });

  it("keeps timer-first routing and uses tier as a tie-breaker", () => {
    const rotator = new AccountRotator(makeConfig()) as any;
    rotator.stopQuotaPolling();
    advertiseGoogleModelForRotator(rotator);
    rotator.accounts[0].quota = [
      {
        modelKey: "gemini",
        displayName: "G3.1Pro",
        percentRemaining: 50,
        resetTime: null,
        timerType: "7d",
      },
    ];
    rotator.accounts[1].quota = [
      {
        modelKey: "gemini",
        displayName: "G3.1Pro",
        percentRemaining: 50,
        resetTime: null,
        timerType: "7d",
      },
    ];
    rotator.accounts[0].healthScore = 0.9;
    rotator.accounts[1].healthScore = 0.9;

    const best = rotator.pickBestModelAccount("gemini-3.1-pro", Date.now(), -1);
    assert.equal(best?.config.email, "b@example.com");
  });

  it("skips empty Codex credentials and reports the actual rejection", () => {
    const rotator = new AccountRotator({
      ...makeConfig(),
      accounts: [
        {
          email: "empty-codex@example.com",
          credentials: [{ provider: "openai-codex", refreshToken: "" }],
          tier: "free",
        },
        {
          email: "valid-codex@example.com",
          credentials: [{ provider: "openai-codex", refreshToken: "codex-refresh" }],
          tier: "free",
        },
      ],
    }) as any;
    rotator.stopQuotaPolling();
    for (const account of rotator.accounts) {
      account.quota = [{
        modelKey: "openai-codex",
        displayName: "Codex",
        providerId: "openai-codex",
        percentRemaining: 100,
        resetTime: null,
        timerType: "fresh",
      }];
    }

    const modelKey = "openai-codex:gpt-5.6-luna";
    const best = rotator.pickBestModelAccount(modelKey, Date.now(), -1);
    assert.equal(best?.config.email, "valid-codex@example.com");

    const diagnostics = rotator.buildRoutingDiagnostics(modelKey, Date.now());
    const empty = diagnostics.accounts.find(
      (account: any) => account.email === "empty-codex@example.com",
    );
    assert.equal(empty?.rejectedReason, "provider-ineligible");
    assert.equal(empty?.rejectedDetail, "Codex credential is missing or empty");
  });

  it("deduplicates repeated no-route warnings for the same model", async () => {
    const rotator = new AccountRotator(makeConfig()) as any;
    rotator.stopQuotaPolling();
    for (const account of rotator.accounts) {
      account.quota = [{
        modelKey: "gemini",
        displayName: "Gemini",
        percentRemaining: 0,
        resetTime: null,
        timerType: "5h",
      }];
    }
    const logs: Array<{ message: string; level?: string }> = [];
    rotator.log = (message: string, level?: string) => logs.push({ message, level });
    rotator.activateModelAccount = async () => rotator.accounts[0];

    await rotator.rotateModel("gemini", Date.now(), -1);
    rotator.accounts[0].quota[0].percentRemaining = 100;
    await rotator.rotateModel("gemini", Date.now(), -1);
    rotator.accounts[0].quota[0].percentRemaining = 0;
    await rotator.rotateModel("gemini", Date.now(), -1);

    assert.equal(
      logs.filter((entry) => entry.message.includes("All accounts disabled or unavailable")).length,
      1,
    );
  });

  it("does not spam provider-mismatch warnings while a provider is cooling down", async () => {
    const rotator = new AccountRotator({
      ...makeConfig(),
      accounts: [{
        email: "codex-cooling@example.com",
        credentials: [{ provider: "openai-codex", refreshToken: "codex-refresh" }],
      }],
    }) as any;
    rotator.stopQuotaPolling();
    const account = rotator.accounts[0];
    account.providerCooldowns = { "openai-codex": Date.now() + 60_000 };
    account.quota = [{
      modelKey: "openai-codex",
      displayName: "Codex",
      providerId: "openai-codex",
      percentRemaining: 0,
      resetTime: new Date(Date.now() + 60_000).toISOString(),
      timerType: "5h",
    }];
    rotator.modelState.set("openai-codex:gpt-5.6-luna", {
      activeAccountIndex: 0,
      quotaAtRotationStart: 0,
      requestsOnActiveAccount: 0,
    });
    const logs: string[] = [];
    rotator.log = (message: string) => logs.push(message);

    await rotator.getActiveAccount("gpt-5.6-luna");
    await rotator.getActiveAccount("gpt-5.6-luna");

    assert.equal(logs.filter((message) => message.includes("provider mismatch")).length, 0);
  });

  it("kickstarts the Gemini pool through the shared Gemini 3 upstream model", async () => {
    const originalFetch = globalThis.fetch;
    let requestBody:
      | {
          model?: string;
          request?: {
            contents?: Array<{ parts?: Array<{ text?: string }> }>;
            generationConfig?: Record<string, unknown>;
          };
        }
      | undefined;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("streamGenerateContent")) {
        requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
        return new Response("", { status: 200 });
      }
      if (url.includes("fetchAvailableModels")) {
        return new Response(JSON.stringify({ models: {} }), { status: 200 });
      }
      throw new Error(`Unexpected fetch in direct kickstart test: ${url}`);
    }) as typeof fetch;

    try {
      const rotator = new AccountRotator(makeConfig()) as any;
      rotator.stopQuotaPolling();
      rotator.accounts[0].accessToken = "test-access-token";
      rotator.accounts[0].tokenExpires = Date.now() + 60_000;

      // The canonical quota pool key for Gemini is "gemini" (from QUOTA_MODEL_KEYS)
      const result = await rotator.kickstartTimerForAccount(
        "a@example.com",
        "gemini",
      );
      assert.equal(result.ok, true);
      assert.equal(result.upstreamModel, "gemini-3.8-flash-tiered");
      assert.equal(requestBody?.model, "gemini-3.8-flash-tiered");
      assert.equal(
        requestBody?.request?.contents?.[0]?.parts?.[0]?.text,
        "<USER_REQUEST>\nHola\n</USER_REQUEST>",
      );
      assert.equal(requestBody?.request?.generationConfig, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("uses an advertised Pro Claude kickstart model and falls back after a 503", async () => {
    const originalFetch = globalThis.fetch;
    const requestedModels: string[] = [];
    globalThis.fetch = (async (input, init) => {
      if (String(input).includes("writeTrajectoryAcls")) {
        return new Response("{}", { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as { model?: string };
      requestedModels.push(body.model ?? "");
      return requestedModels.length === 1
        ? new Response("model temporarily unavailable", { status: 503 })
        : new Response("", { status: 200 });
    }) as typeof fetch;

    try {
      const config = makeConfig();
      config.accounts![1].tier = "pro";
      const rotator = new AccountRotator(config) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[1];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;
      setAntigravityModelsForTest(
        ["claude-sonnet-5-5-low", "claude-sonnet-5-5-medium"],
        rotator.accounts.map((candidate: any) => getAccountIdentity(candidate)),
      );

      const result = await rotator.kickstartTimerForAccount("b@example.com", "claude", false);

      assert.deepEqual(requestedModels, ["claude-sonnet-5-5-low", "claude-sonnet-5-5-medium"]);
      assert.equal(result.ok, true);
      assert.equal(result.status, 200);
      assert.equal(result.upstreamModel, "claude-sonnet-5-5-medium");
      assert.equal(account.consecutiveErrors, 0, "model-specific 503s must not penalize the account");
      assert.equal(account.disabled, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("respects explicit Free tier when selecting Claude kickstart candidates", () => {
    const config = makeConfig();
    config.accounts![1].tier = "pro";
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    // Explicit free tier wins over a stale legacy `type: pro` declaration.
    rotator.accounts[0].config.type = "pro";
    setAntigravityModelsForTest(
      ["gpt-oss-120b-medium", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium"],
      rotator.accounts.map((candidate: any) => getAccountIdentity(candidate)),
    );
    const adapter = getProviderAdapter("google-antigravity");

    assert.deepEqual(
      adapter.getKickstartModelsForPool?.("claude", rotator.accounts[0]),
      ["gpt-oss-120b-medium"],
    );
    const proCandidates = adapter.getKickstartModelsForPool?.("claude", rotator.accounts[1]);
    assert.deepEqual(
      proCandidates,
      ["claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "gpt-oss-120b-medium"],
      "advertised paid models lead, with the historical primary last for compatibility",
    );
  });

  it("falls back after a model-specific Claude 403 without invalidating the account", async () => {
    const originalFetch = globalThis.fetch;
    const requestedModels: string[] = [];
    globalThis.fetch = (async (input, init) => {
      if (String(input).includes("writeTrajectoryAcls")) {
        return new Response("{}", { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as { model?: string };
      requestedModels.push(body.model ?? "");
      return requestedModels.length === 1
        ? new Response(JSON.stringify({
            error: {
              status: "PERMISSION_DENIED",
              message: "Model not available for this account.",
            },
          }), { status: 403 })
        : new Response("", { status: 200 });
    }) as typeof fetch;

    try {
      const config = makeConfig();
      config.accounts![1].tier = "pro";
      const rotator = new AccountRotator(config) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[1];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;
      setAntigravityModelsForTest(
        ["claude-sonnet-5-5-low", "claude-sonnet-5-5-medium"],
        rotator.accounts.map((candidate: any) => getAccountIdentity(candidate)),
      );

      const result = await rotator.kickstartTimerForAccount("b@example.com", "claude", false);

      assert.deepEqual(requestedModels, ["claude-sonnet-5-5-low", "claude-sonnet-5-5-medium"]);
      assert.equal(result.ok, true);
      assert.equal(result.upstreamModel, "claude-sonnet-5-5-medium");
      assert.equal(account.invalidProviders?.["google-antigravity"], undefined);
      assert.equal(account.flagged, false);
      assert.equal(account.disabled, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not fall back to another Claude model on 429 quota exhaustion", async () => {
    const originalFetch = globalThis.fetch;
    const requestedModels: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { model?: string };
      requestedModels.push(body.model ?? "");
      return new Response(JSON.stringify({
        error: {
          status: "RESOURCE_EXHAUSTED",
          message: "quota exceeded. Resets in 30m",
        },
      }), { status: 429 });
    }) as typeof fetch;

    try {
      const config = makeConfig();
      config.accounts![1].tier = "pro";
      const rotator = new AccountRotator(config) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[1];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;
      setAntigravityModelsForTest(
        ["claude-sonnet-5-5-low", "claude-sonnet-5-5-medium"],
        rotator.accounts.map((candidate: any) => getAccountIdentity(candidate)),
      );

      const result = await rotator.kickstartTimerForAccount("b@example.com", "claude", false);

      assert.deepEqual(requestedModels, ["claude-sonnet-5-5-low"]);
      assert.equal(result.ok, false);
      assert.equal(result.status, 429);
      assert.equal(result.upstreamModel, "claude-sonnet-5-5-low");
      assert.equal(account.disabled, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("backs off failing Claude kickstart candidates without counting them as account errors", async () => {
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return new Response("temporarily unavailable", { status: 503 });
    }) as typeof fetch;

    try {
      const config = makeConfig();
      config.accounts![1].tier = "pro";
      const rotator = new AccountRotator(config) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[1];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;
      setAntigravityModelsForTest(
        ["claude-sonnet-5-5-low", "claude-sonnet-5-5-medium"],
        rotator.accounts.map((candidate: any) => getAccountIdentity(candidate)),
      );

      const first = await rotator.kickstartTimerForAccount("b@example.com", "claude", false);
      const second = await rotator.kickstartTimerForAccount("b@example.com", "claude", false);

      assert.equal(first.ok, false);
      assert.equal(first.status, 503);
      assert.equal(second.ok, false);
      assert.equal(second.status, 503);
      assert.equal(requests, 2, "each advertised paid candidate should be attempted once");
      assert.equal(account.consecutiveErrors, 0);
      assert.equal(account.disabled, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("kickstarts family pool keys (gemini, claude) and kickstartAllFreshTimers", async () => {
    const originalFetch = globalThis.fetch;
    const requestedModels: string[] = [];
    let quotaPolls = 0;
    const mockQuotaResponse = {
      models: {
        "gemini-3.8-flash-high": { quotaInfo: { remainingFraction: 1.0, resetTime: null } },
        "claude-opus-4-6-thinking": { quotaInfo: { remainingFraction: 1.0, resetTime: null } },
      },
    };
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("streamGenerateContent")) {
        const body = JSON.parse(String(init?.body)) as { model?: string };
        if (body.model) requestedModels.push(body.model);
        return new Response("", { status: 200 });
      }
      if (url.includes("fetchAvailableModels")) {
        quotaPolls++;
        return new Response(JSON.stringify(mockQuotaResponse), { status: 200 });
      }
      throw new Error(`Unexpected fetch in kickstart test: ${url}`);
    }) as typeof fetch;

    try {
      const rotator = new AccountRotator(makeConfig()) as any;
      rotator.stopQuotaPolling();
      rotator.accounts[0].accessToken = "test-access-token";
      rotator.accounts[0].tokenExpires = Date.now() + 60_000;
      rotator.accounts[0].quota = [
        {
          modelKey: "gemini",
          displayName: "Gemini",
          providerId: "google-antigravity",
          percentRemaining: 100,
          resetTime: null,
          timerType: "fresh",
        },
        {
          modelKey: "claude",
          displayName: "Claude",
          providerId: "google-antigravity",
          percentRemaining: 100,
          resetTime: null,
          timerType: "fresh",
        },
      ];

      const resGemini = await rotator.kickstartTimerForAccount("a@example.com", "gemini");
      assert.equal(resGemini.ok, true);
      assert.equal(resGemini.upstreamModel, "gemini-3.8-flash-tiered");
      assert.equal(quotaPolls, 1, "a direct kickstart must refresh quota immediately");

      quotaPolls = 0;
      const resClaude = await rotator.kickstartTimerForAccount("a@example.com", "claude");
      assert.equal(resClaude.ok, true);
      assert.equal(resClaude.upstreamModel, "gpt-oss-120b-medium");
      assert.equal(quotaPolls, 1, "a direct kickstart must refresh quota immediately");

      requestedModels.length = 0;
      quotaPolls = 0;
      const allRes = await rotator.kickstartAllFreshTimers("a@example.com");
      assert.equal(allRes.ok, true);
      assert.equal(allRes.results.length, 2);
      assert.deepEqual(
        allRes.results.map((r: any) => r.upstreamModel).sort(),
        ["gemini-3.8-flash-tiered", "gpt-oss-120b-medium"].sort(),
      );
      assert.deepEqual(requestedModels.sort(), ["gemini-3.8-flash-tiered", "gpt-oss-120b-medium"].sort());
      assert.equal(quotaPolls, 1, "bulk kickstart must perform one account repoll");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("serializes quota polls per account and publishes the trailing snapshot", async () => {
    const rotator = new AccountRotator(makeConfig()) as any;
    rotator.stopQuotaPolling();
    const account = rotator.accounts[0];
    account.accessToken = "test-access-token";
    account.tokenExpires = Date.now() + 60_000;

    const adapter = getProviderAdapter("google-antigravity") as any;
    const originalFetchQuota = adapter.fetchQuota;
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let announceFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      announceFirst = resolve;
    });

    adapter.fetchQuota = async (target: any) => {
      calls++;
      const call = calls;
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        if (call === 1) {
          announceFirst();
          await firstGate;
        }
        target.quota = [
          {
            modelKey: "claude",
            displayName: "Claude",
            providerId: "google-antigravity",
            percentRemaining: call === 1 ? 10 : 90,
            resetTime: null,
            timerType: "fresh",
          },
        ];
      } finally {
        active--;
      }
    };

    try {
      const first = rotator.pollAccountQuota(account);
      await firstStarted;
      const second = rotator.pollAccountQuota(account);
      await new Promise<void>((resolve) => setImmediate(resolve));
      releaseFirst();
      await Promise.all([first, second]);

      assert.equal(calls, 2, "one overlapping request must schedule one trailing repoll");
      assert.equal(maxActive, 1, "quota fetches for one account must never overlap");
      assert.equal(account.quota[0]?.percentRemaining, 90, "the trailing snapshot must win");
    } finally {
      adapter.fetchQuota = originalFetchQuota;
      releaseFirst();
    }
  });

  it("reconciles an exhausted Google pool cooldown with its latest RAW POLL reset", async () => {
    const now = Date.now();
    const claudeResetTime = new Date(now + 51 * 60_000).toISOString();
    const geminiResetTime = new Date(now + 4 * 60 * 60_000).toISOString();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      assert.match(String(input), /fetchAvailableModels/);
      return new Response(
        JSON.stringify({
          models: {
            "claude-opus-4-6-thinking": {
              quotaInfo: { remainingFraction: 0, resetTime: claudeResetTime },
            },
            "gemini-3.1-pro": {
              quotaInfo: { remainingFraction: 0.93, resetTime: geminiResetTime },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const rotator = new AccountRotator({
      ...makeConfig(),
      accounts: [makeConfig().accounts[0]],
    }) as any;
    rotator.stopQuotaPolling();
    const account = rotator.accounts[0];
    account.accessToken = "test-access-token";
    account.tokenExpires = now + 60_000;
    account.cooldownsByModel = { claude: now + 80 * 60_000 };

    let saves = 0;
    let drains = 0;
    rotator.scheduleStateSave = () => saves++;
    rotator.requestWaiterDrain = () => drains++;

    try {
      await rotator.pollAccountQuota(account);

      assert.equal(
        account.cooldownsByModel.claude,
        new Date(claudeResetTime).getTime(),
      );
      assert.equal(account.cooldownsByModel.gemini, undefined);
      assert.equal(account.cooldownsByModel.__default__, undefined);
      assert.equal(rotator.isRoutableForModel(account, "gemini", Date.now()), true);
      assert.equal(saves, 1);
      assert.equal(drains, 1);

      await rotator.pollAccountQuota(account);
      assert.equal(saves, 2, "a successful snapshot persists its refreshed capture time");
      assert.equal(drains, 1, "an unchanged reset must not drain waiters again");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("shares one auto-warmup cycle across overlapping quota polls", async () => {
    const originalFetch = globalThis.fetch;
    const requestedModels: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (!url.includes("streamGenerateContent")) {
        throw new Error(`Unexpected fetch in overlapping warmup test: ${url}`);
      }
      const body = JSON.parse(String(init?.body)) as { model?: string };
      if (body.model) requestedModels.push(body.model);
      return new Response("", { status: 200 });
    }) as typeof fetch;

    const rotator = new AccountRotator({
      ...makeConfig(),
      accounts: [makeConfig().accounts[0]],
    }) as any;
    rotator.stopQuotaPolling();
    const account = rotator.accounts[0];
    account.accessToken = "test-access-token";
    account.tokenExpires = Date.now() + 60_000;
    account.allowFreshWindowStartsOverride = true;
    account.quota = [
      {
        modelKey: "gemini",
        displayName: "Gemini",
        providerId: "google-antigravity",
        percentRemaining: 100,
        resetTime: null,
        timerType: "fresh",
      },
      {
        modelKey: "claude",
        displayName: "Claude",
        providerId: "google-antigravity",
        percentRemaining: 100,
        resetTime: null,
        timerType: "fresh",
      },
    ];
    rotator.autoWarmupEnabled = true;

    let pollCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let announceFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      announceFirst = resolve;
    });
    rotator.pollAccountQuota = async () => {
      pollCalls++;
      if (pollCalls === 1) {
        announceFirst();
        await firstGate;
      }
      return true;
    };

    try {
      const first = rotator.pollAllQuotas();
      await firstStarted;
      const second = rotator.pollAllQuotas();
      await new Promise<void>((resolve) => setImmediate(resolve));
      releaseFirst();
      await Promise.all([first, second]);

      assert.deepEqual(
        requestedModels.sort(),
        ["gemini-3.8-flash-tiered", "gpt-oss-120b-medium"].sort(),
        "each upstream should be warmed exactly once",
      );
      assert.equal(pollCalls, 2, "one initial poll plus one post-warmup repoll");
    } finally {
      globalThis.fetch = originalFetch;
      releaseFirst();
    }
  });

  it("kickstarts gpt-oss:20b through Ollama on a Google plus Ollama account", async () => {
    const config = makeConfig();
    config.accounts = [
      {
        email: "dual-gpt-oss@example.com",
        credentials: [
          { provider: "google-antigravity", refreshToken: "g", projectId: "pg" },
          { provider: "ollama", apiKey: "o" },
        ],
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    const account = rotator.accounts[0];
    account.accessToken = "google-access-token";
    account.tokenExpires = Date.now() + 60_000;
    account.quota = [
      {
        modelKey: "session",
        displayName: "Ollama Session",
        providerId: "ollama",
        percentRemaining: 100,
        resetTime: null,
        timerType: "fresh",
      },
    ];

    const originalFetch = globalThis.fetch;
    const calls: Array<{
      url: string;
      authorization: string | null;
      body: { model?: string };
    }> = [];
    globalThis.fetch = (async (input, init) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)) as { model?: string },
      });
      return new Response("", { status: 200 });
    }) as typeof fetch;
    const recordedPools: string[] = [];
    rotator.recordRequest = (_target: unknown, model: string) => {
      recordedPools.push(model);
      return false;
    };
    let quotaPolls = 0;
    rotator.pollAccountQuota = async () => {
      quotaPolls++;
      return true;
    };

    try {
      const result = await rotator.kickstartTimerForAccount(
        "dual-gpt-oss@example.com",
        "gpt-oss:20b",
      );

      assert.equal(result.ok, true);
      assert.equal(result.upstreamModel, "gpt-oss:20b");
      assert.equal(calls.length, 1, "the kickstart must make no Google request");
      assert.match(calls[0].url, /\/api\/chat$/);
      assert.equal(calls[0].authorization, "Bearer o");
      assert.equal(calls[0].body.model, "gpt-oss:20b");
      assert.deepEqual(recordedPools, ["session"]);
      assert.equal(quotaPolls, 1, "a direct kickstart must refresh quota immediately");
      assert.equal(providerAdapterForModel(account, "gpt-oss:20b", rotator).id, "ollama");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps the provider verification reason when a kickstart invalidates the provider credential", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: {
        status: "PERMISSION_DENIED",
        message: "Verify your account to continue.",
        details: [{ reason: "VALIDATION_REQUIRED" }],
      },
    }), { status: 403 })) as typeof fetch;

    try {
      const rotator = new AccountRotator(makeConfig()) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[0];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;

      const result = await rotator.kickstartTimerForAccount("a@example.com", "claude", false);
      assert.equal(result.status, 403);
      // Provider-scoped: invalidProviders should be set, not account.flagged
      assert.ok(account.invalidProviders?.["google-antigravity"], "provider should be marked invalid");
      assert.match(account.lastError, /Verify your account to continue/);
      assert.match(account.lastError, /VALIDATION_REQUIRED/);
      account.invalidProviders = undefined;
      account.lastError = null;
      await rotator.saveState();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not flag an account for a model-specific kickstart 403", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: { status: "PERMISSION_DENIED", message: "Model is not available for this account." },
    }), { status: 403 })) as typeof fetch;

    try {
      const rotator = new AccountRotator(makeConfig()) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[1];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;

      const result = await rotator.kickstartTimerForAccount("b@example.com", "claude", false);
      assert.equal(result.status, 403);
      assert.equal(account.flagged, false);
      assert.equal(account.disabled, false);
      assert.match(account.lastError, /Model is not available/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  for (const [source, operation, expectedInitialCalls] of [
    ["kickstart", "streamGenerateContent", 2],
    ["loadCodeAssist", "loadCodeAssist", 2],
    ["fetchAvailableModels", "fetchAvailableModels", 3],
    ["retrieveUserQuotaSummary", "retrieveUserQuotaSummary", 4],
    ["fetchAdminControls", "fetchAdminControls", 5],
    ["fetchUserInfo", "fetchUserInfo", 6],
    ["listExperiments", "listExperiments", 7],
    ["fetchQuotaStatus", "fetchQuotaStatus", 9],
  ] as const) {
    it(`persists a ToS quarantine from ${operation} without pausing other accounts`, async (t) => {
      const config = makeConfig();
      const email = `${operation}@example.com`;
      const healthyEmail = `${operation}-healthy@example.com`;
      config.accounts = config.accounts!.map((entry, index) => ({
        ...entry, email: index === 0 ? email : healthyEmail, tier: "pro",
      }));
      const rotator = new AccountRotator(config) as any;
      rotator.stopQuotaPolling();
      advertiseGoogleModelForRotator(rotator, "gemini-3.8-flash-tiered");
      rotator.ensureValidTokenForProvider = async () => {};
      const account = rotator.accounts[0];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;
      const shadowQuota = operation === "fetchQuotaStatus";
      const previousUseAicode = process.env.USE_AICODE;
      process.env.USE_AICODE = shadowQuota ? "true" : "false";
      t.after(() => {
        if (previousUseAicode === undefined) delete process.env.USE_AICODE;
        else process.env.USE_AICODE = previousUseAicode;
      });
      account.tokenScopes = ["https://www.googleapis.com/auth/aicode"];
      account.aicodeEligibility = undefined;

      const calls: string[] = [];
      const message = "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.";
      t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes(operation)) {
          return Response.json({ error: { code: 403, status: "PERMISSION_DENIED", message } }, { status: 403 });
        }
        if (url.includes("loadCodeAssist")) return Response.json({ cloudaicompanionProject: "p", currentTier: { id: "standard-tier" } });
        if (url.includes("fetchAvailableModels")) return Response.json({ models: { "gemini-3.8-flash-tiered": { quotaInfo: { remainingFraction: 1 } } } });
        if (url.includes("listExperiments")) {
          return Response.json({
            flags: shadowQuota ? [{ name: "dark-launch-aicode-quota-status", boolValue: true }] : [],
          });
        }
        if (
          url.includes("oauth2/v2/userinfo") ||
          url.includes("retrieveUserQuotaSummary") ||
          url.includes("fetchAdminControls") ||
          url.includes("fetchUserInfo") ||
          url.includes("fetchConfig") ||
          url.includes("writeTrajectoryAcls")
        ) {
          return Response.json({});
        }
        throw new Error(`Unexpected fetch URL in sanction test: ${url}`);
      });

      if (source === "kickstart") {
        const result = await rotator.kickstartTimerForAccount(email, "gemini");
        assert.equal(result.status, 403);
      } else {
        await rotator.pollAccountQuota(account);
      }
      assert.equal(calls.length, expectedInitialCalls, "no additional calls to the provider after a sanction");
      assert.equal(account.flagged, false, "a provider sanction must not flag the whole account");
      const quarantine = account.quarantinedProviders?.["google-antigravity"];
      assert.ok(quarantine, "google-antigravity is quarantined");
      assert.equal(typeof quarantine.quarantinedAt, "number");
      assert.ok(quarantine.quarantinedAt > 0, "records ban detection timestamp");
      assert.match(quarantine.reason, new RegExp(`^Quarantined after 403 \\(${source}\\): .*violation of Terms of Service`));
      assert.deepEqual(quarantine.sanction, { operation: source, httpStatus: 403, googleStatus: "PERMISSION_DENIED" });
      assert.equal(account.invalidProviders?.["google-antigravity"], quarantine.reason, "the quarantined provider is blocked");
      const saved = JSON.parse(readFileSync(join(testDir, "state.json"), "utf-8"));
      assert.equal(saved.accounts[email].flagged, false, "quarantine is written before the request completes");
      assert.equal(saved.accounts[email].flaggedAt, undefined);
      assert.equal(saved.accounts[email].flagReason, null);
      assert.deepEqual(saved.accounts[email].quarantinedProviders?.["google-antigravity"], quarantine);

      const restarted = new AccountRotator(config) as any;
      restarted.stopQuotaPolling();
      assert.equal(restarted.accounts[0].flagged, false);
      assert.deepEqual(restarted.accounts[0].quarantinedProviders?.["google-antigravity"], quarantine);
      assert.equal(restarted.accounts[0].invalidProviders?.["google-antigravity"], quarantine.reason);
      assert.deepEqual(restarted.getStatus().accounts[0].quarantinedProviders?.["google-antigravity"], quarantine);
      assert.equal(restarted.getStatus().accounts[0].flaggedAt, undefined);
      assert.equal(restarted.getStatus().protectivePauseRemaining, 0);
      restarted.recordRequest(restarted.accounts[0], "gemini-3.8-flash-tiered", "google-antigravity");
      assert.deepEqual(restarted.accounts[0].quarantinedProviders?.["google-antigravity"], quarantine, "an already in-flight success keeps the quarantine");
      await restarted.pollAccountQuota(restarted.accounts[0]);
      assert.equal((await restarted.kickstartTimerForAccount(email, "gemini")).status, 409);
      assert.equal(calls.length, expectedInitialCalls, "restart prevents new requests to the quarantined account");
      restarted.ensureValidTokenForProvider = async () => {};
      const healthy = await restarted.getActiveAccount("gemini-3.8-flash-tiered", undefined, "google-antigravity");
      assert.equal(healthy?.config.email, healthyEmail);
      restarted.finishRequest(healthy, "gemini-3.8-flash-tiered", "google-antigravity");

      if (source === "kickstart") {
        t.mock.method(restarted, "pollAllQuotas", async () => {});
        await restarted.addOrUpdateAccount({ ...config.accounts![0], refreshToken: "new-refresh-token" });
        assert.notEqual(restarted.getStatus().accounts[0].status, "flagged", "OAuth login cannot lift a provider sanction");
        assert.deepEqual(restarted.accounts[0].quarantinedProviders?.["google-antigravity"], quarantine, "OAuth login preserves the provider quarantine");
        assert.equal(restarted.accounts[0].invalidProviders?.["google-antigravity"], quarantine.reason, "the quarantined provider stays blocked after re-authentication");
        assert.equal(await restarted.restoreAccount(email), true);
        assert.equal(restarted.accounts[0].flagged, false, "explicit restore clears the local quarantine");
        assert.equal(restarted.accounts[0].quarantinedProviders, undefined);
        assert.equal(restarted.accounts[0].invalidProviders?.["google-antigravity"], undefined);
        assert.equal(restarted.getStatus().accounts[0].quarantinedProviders, undefined);
      }
    });
  }

  it("keeps Codex routing on an Antigravity-quarantined dual account and migrates legacy flagged state", async () => {
    const config = makeConfig();
    config.accounts = [
      {
        email: "dual-codex@example.com",
        credentials: [
          { provider: "google-antigravity", refreshToken: "g", projectId: "pg" },
          { provider: "openai-codex", refreshToken: "c", providerAccountId: "c1" },
        ],
        tier: "pro",
      },
      {
        email: "google-only@example.com",
        credentials: [{ provider: "google-antigravity", refreshToken: "g2", projectId: "pg2" }],
        tier: "pro",
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    advertiseGoogleModelForRotator(rotator, "gemini-3.8-flash-tiered");
    rotator.setCodexModels(["gpt-6.1-terra"]);
    rotator.ensureValidTokenForProvider = async () => {};
    const { accessEvidenceStore } = await import("../src/access-evidence.js");
    accessEvidenceStore().declarePlan(rotator.accounts[0].config, "openai-codex", "plus");
    const account = rotator.accounts[0];
    account.quota = [
      { modelKey: "openai-codex", displayName: "Codex", providerId: "openai-codex", percentRemaining: 100, resetTime: null, timerType: "7d" },
      { modelKey: "gemini", displayName: "Gemini", providerId: "google-antigravity", percentRemaining: 100, resetTime: null, timerType: "7d" },
    ];

    await rotator.quarantineAccountAfterForbidden(account, {
      operation: "generation",
      httpStatus: 403,
      googleStatus: "PERMISSION_DENIED",
      googleReason: "TOS_VIOLATION",
    }, "google-antigravity");

    assert.equal(account.flagged, false, "a provider sanction must not flag the whole account");
    assert.ok(account.quarantinedProviders?.["google-antigravity"], "google-antigravity is quarantined");
    assert.equal(account.quarantinedProviders?.["openai-codex"], undefined, "Codex is not quarantined");
    assert.equal(account.invalidProviders?.["openai-codex"], undefined, "Codex credential stays valid");

    const codexAccount = await rotator.getActiveAccount("gpt-6.1-terra", undefined, "openai-codex");
    assert.equal(codexAccount?.config.email, "dual-codex@example.com", "Codex keeps routing on the quarantined account");
    rotator.finishRequest(codexAccount, "gpt-6.1-terra", "openai-codex");

    const googleAccount = await rotator.getActiveAccount("gemini-3.8-flash-tiered", undefined, "google-antigravity");
    assert.equal(googleAccount?.config.email, "google-only@example.com", "Antigravity routes skip the quarantined account");
    rotator.finishRequest(googleAccount, "gemini-3.8-flash-tiered", "google-antigravity");

    // Legacy whole-account state (flagged + antigravitySanction) migrates to a
    // provider-scoped quarantine on load, so Codex resumes without a restore.
    await rotator.flushPendingStateSave();
    const statePath = join(testDir, "state.json");
    const legacy = JSON.parse(readFileSync(statePath, "utf-8"));
    const legacyEntry = legacy.accounts["dual-codex@example.com"];
    const quarantinedAt = legacyEntry.quarantinedProviders["google-antigravity"].quarantinedAt;
    legacy.accounts["dual-codex@example.com"] = {
      ...legacyEntry,
      flagged: true,
      flaggedAt: quarantinedAt,
      flagReason: legacyEntry.quarantinedProviders["google-antigravity"].reason,
      antigravitySanction: { operation: "generation", httpStatus: 403, googleStatus: "PERMISSION_DENIED", googleReason: "TOS_VIOLATION" },
      quarantinedProviders: undefined,
    };
    writeFileSync(statePath, JSON.stringify(legacy));

    const restarted = new AccountRotator(config) as any;
    restarted.stopQuotaPolling();
    restarted.setCodexModels(["gpt-6.1-terra"]);
    restarted.ensureValidTokenForProvider = async () => {};
    const migrated = restarted.accounts[0];
    assert.equal(migrated.flagged, false, "legacy flagged sanction migrates off the whole account");
    assert.equal(migrated.flaggedAt, undefined);
    assert.equal(migrated.quarantinedProviders?.["google-antigravity"]?.quarantinedAt, quarantinedAt);
    assert.equal(migrated.quarantinedProviders?.["google-antigravity"]?.sanction?.googleReason, "TOS_VIOLATION");
    assert.equal(migrated.quarantinedProviders?.["openai-codex"], undefined);
    assert.match(migrated.invalidProviders?.["google-antigravity"] ?? "", /^Quarantined after 403/);

    accessEvidenceStore().declarePlan(migrated.config, "openai-codex", "plus");
    const migratedCodex = await restarted.getActiveAccount("gpt-6.1-terra", undefined, "openai-codex");
    assert.equal(migratedCodex?.config.email, "dual-codex@example.com", "Codex routing resumes after migration");
    restarted.finishRequest(migratedCodex, "gpt-6.1-terra", "openai-codex");
  });

  it("uses the Antigravity reset duration for a kickstart 429 on one pool", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            status: "RESOURCE_EXHAUSTED",
            message: "quota exceeded. Resets in 1h20m14s",
          },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    try {
      const rotator = new AccountRotator({
        ...makeConfig(),
        accounts: [makeConfig().accounts[0]],
      }) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[0];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;
      account.quota = [
        {
          modelKey: "claude",
          displayName: "Claude",
          providerId: "google-antigravity",
          percentRemaining: 100,
          resetTime: null,
          timerType: "fresh",
        },
        {
          modelKey: "gemini",
          displayName: "Gemini",
          providerId: "google-antigravity",
          percentRemaining: 100,
          resetTime: null,
          timerType: "fresh",
        },
      ];

      const before = Date.now();
      const result = await rotator.kickstartTimerForAccount(
        "a@example.com",
        "claude",
        false,
      );
      const after = Date.now();

      assert.equal(result.status, 429);
      assert.ok(account.cooldownsByModel.claude >= before + 4_814_000);
      assert.ok(account.cooldownsByModel.claude <= after + 4_814_000);
      assert.equal(account.cooldownsByModel.gemini, undefined);
      assert.equal(account.cooldownsByModel.__default__, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("falls back to 30 minutes for a kickstart RESOURCE_EXHAUSTED without a duration", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: { status: "RESOURCE_EXHAUSTED", message: "quota exceeded" },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    try {
      const rotator = new AccountRotator({
        ...makeConfig(),
        accounts: [makeConfig().accounts[0]],
      }) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[0];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;
      account.quota = [
        {
          modelKey: "gemini",
          displayName: "Gemini",
          providerId: "google-antigravity",
          percentRemaining: 100,
          resetTime: null,
          timerType: "fresh",
        },
      ];

      const before = Date.now();
      const result = await rotator.kickstartTimerForAccount(
        "a@example.com",
        "gemini",
        false,
      );
      const after = Date.now();

      assert.equal(result.status, 429);
      assert.ok(account.cooldownsByModel.gemini >= before + 1_800_000);
      assert.ok(account.cooldownsByModel.gemini <= after + 1_800_000);
      assert.equal(account.cooldownsByModel.__default__, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("caps a generic kickstart 429 retry-after at 30 minutes", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: { status: "RATE_LIMITED", message: "rate limit exceeded" },
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "7200",
          },
        },
      )) as typeof fetch;

    try {
      const rotator = new AccountRotator({
        ...makeConfig(),
        accounts: [makeConfig().accounts[0]],
      }) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[0];
      account.accessToken = "test-access-token";
      account.tokenExpires = Date.now() + 60_000;
      account.quota = [
        {
          modelKey: "gemini",
          displayName: "Gemini",
          providerId: "google-antigravity",
          percentRemaining: 100,
          resetTime: null,
          timerType: "fresh",
        },
      ];

      let recordedCooldownMs: number | undefined;
      rotator.recordProvider429 = (
        _target: unknown,
        model: string,
        cooldownMs: number,
      ) => {
        assert.equal(model, "gemini");
        recordedCooldownMs = cooldownMs;
      };

      const result = await rotator.kickstartTimerForAccount(
        "a@example.com",
        "gemini",
        false,
      );

      assert.equal(result.status, 429);
      assert.equal(recordedCooldownMs, 1_800_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps an Ollama kickstart 429 on the session pool", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: { message: "too many requests" } }),
        { status: 429, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    try {
      const config = makeConfig();
      config.accounts = [
        {
          email: "ollama-429@example.com",
          credentials: [{ provider: "ollama", apiKey: "ollama-secret" }],
        },
      ];
      const rotator = new AccountRotator(config) as any;
      rotator.stopQuotaPolling();
      const account = rotator.accounts[0];
      account.quota = [
        {
          modelKey: "session",
          displayName: "Ollama Session",
          providerId: "ollama",
          percentRemaining: 100,
          resetTime: null,
          timerType: "fresh",
        },
      ];

      const result = await rotator.kickstartTimerForAccount(
        "ollama-429@example.com",
        "gpt-oss:20b",
        false,
      );

      assert.equal(result.status, 429);
      assert.deepEqual(Object.keys(account.cooldownsByModel), ["session"]);
      assert.equal(account.cooldownsByModel.__default__, undefined);
      assert.deepEqual(rotator.provider429Events, []);
      assert.deepEqual(rotator.modelBreakers, {});
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not kickstart a non-fresh pool whose reset time is unknown", async () => {
    const rotator = new AccountRotator({
      ...makeConfig(),
      accounts: [makeConfig().accounts[0]],
    }) as any;
    rotator.stopQuotaPolling();
    rotator.accounts[0].quota = [
      {
        modelKey: "gemini",
        displayName: "Gemini",
        providerId: "google-antigravity",
        percentRemaining: 100,
        resetTime: null,
        timerType: "5h",
      },
    ];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      throw new Error(`Unexpected fetch for non-fresh timer: ${String(input)}`);
    }) as typeof fetch;
    try {
      const result = await rotator.kickstartAllFreshTimers("a@example.com");
      assert.deepEqual(result.results, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not send an Ollama kickstart from a Codex-only account", async () => {
    const rotator = new AccountRotator({
      ...makeConfig(),
      accounts: [
        {
          email: "codex-kickstart@example.com",
          credentials: [
            {
              provider: "openai-codex",
              refreshToken: "refresh",
              providerAccountId: "acct-codex",
            },
          ],
        },
      ],
    }) as any;
    rotator.stopQuotaPolling();
    const account = rotator.accounts[0];
    account.providerTokens = {
      "openai-codex": {
        accessToken: "codex-access-token",
        tokenExpires: Date.now() + 120_000,
      },
    };
    account.quota = [
      {
        modelKey: "session",
        displayName: "Ollama Cloud",
        providerId: "ollama",
        percentRemaining: 100,
        resetTime: null,
        timerType: "fresh",
      },
    ];

    let fetchCalled = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;
    try {
      const result = await rotator.kickstartAllFreshTimers(
        "codex-kickstart@example.com",
      );
      assert.deepEqual(result.results, []);
      assert.equal(account.flagged, false);
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("kickstarts idle Codex timers with gpt-5.6-luna and refreshes past the quota cache", async () => {
    const rotator = new AccountRotator({
      ...makeConfig(),
      accounts: [
        {
          email: "codex-real-kickstart@example.com",
          credentials: [
            {
              provider: "openai-codex",
              refreshToken: "refresh",
              providerAccountId: "acct-codex",
            },
          ],
        },
      ],
    }) as any;
    rotator.stopQuotaPolling();
    const account = rotator.accounts[0];
    account.providerTokens = {
      "openai-codex": {
        accessToken: "codex-access-token",
        tokenExpires: Date.now() + 120_000,
      },
    };

    let quotaPolls = 0;
    let request: { url: string; headers: Headers; body: Record<string, unknown> } | undefined;
    const originalFetch = globalThis.fetch;
    clearCodexQuotaCache();
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.endsWith("/responses")) {
        request = {
          url,
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        };
        return new Response([
          "event: response.completed\n",
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
        ].join(""), { status: 200 });
      }
      if (url.includes("/wham/usage")) {
        quotaPolls++;
        const seconds = quotaPolls === 1
          ? CODEX_UNSTARTED_TIMER_THRESHOLD_SECONDS + 1
          : 60;
        return new Response(JSON.stringify({
          rate_limit: {
            primary_window: { used_percent: 0, reset_after_seconds: seconds },
            secondary_window: { used_percent: 0, reset_after_seconds: seconds },
          },
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch in Codex kickstart test: ${url}`);
    }) as typeof fetch;

    try {
      await rotator.pollAccountQuota(account);
      assert.equal(account.quota[0]?.timerType, "fresh");

      const result = await rotator.kickstartAllFreshTimers(
        "codex-real-kickstart@example.com",
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.results.map((entry: any) => ({
        quotaPools: entry.quotaPools,
        upstreamModel: entry.upstreamModel,
        ok: entry.ok,
      })), [{
        quotaPools: ["openai-codex"],
        upstreamModel: "gpt-5.6-luna",
        ok: true,
      }]);
      assert.equal(request?.url.endsWith("/responses"), true);
      assert.equal(request?.headers.get("authorization"), "Bearer codex-access-token");
      assert.equal(request?.headers.get("chatgpt-account-id"), "acct-codex");
      assert.equal(request?.body.model, "gpt-5.6-luna");
      assert.equal(quotaPolls, 2, "kickstart must bypass the stale Codex quota cache");
      assert.equal(account.quota[0]?.timerType, "5h");
      assert.ok(account.quota[0]?.resetTime);
    } finally {
      globalThis.fetch = originalFetch;
      clearCodexQuotaCache();
    }
  });

  it("keeps a failed Codex kickstart provider-scoped", async () => {
    const rotator = new AccountRotator({
      ...makeConfig(),
      accounts: [{
        email: "codex-kickstart-auth@example.com",
        credentials: [{
          provider: "openai-codex",
          refreshToken: "refresh",
          providerAccountId: "acct-codex",
        }],
      }],
    }) as any;
    rotator.stopQuotaPolling();
    const account = rotator.accounts[0];
    account.providerTokens = {
      "openai-codex": {
        accessToken: "codex-access-token",
        tokenExpires: Date.now() + 120_000,
      },
    };
    account.quota = [{
      modelKey: "openai-codex",
      displayName: "Codex",
      providerId: "openai-codex",
      percentRemaining: 100,
      resetTime: null,
      timerType: "fresh",
    }];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith("/responses")) return new Response("unauthorized", { status: 401 });
      throw new Error(`Unexpected fetch in Codex auth kickstart test: ${url}`);
    }) as typeof fetch;
    try {
      const result = await rotator.kickstartTimerForAccount(
        "codex-kickstart-auth@example.com",
        "openai-codex",
        false,
      );
      assert.equal(result.status, 401);
      assert.equal(account.flagged, false);
      assert.ok(account.invalidProviders?.["openai-codex"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("surfaces admin exposure warnings in status when token is missing", () => {
    const rotator = new AccountRotator(makeConfig());
    rotator.stopQuotaPolling();
    const status = rotator.getStatus();
    assert.equal(status.security.adminTokenConfigured, false);
    assert.match(status.security.warning || "", /TUXEVIL_ROTATOR_ADMIN_TOKEN/);
  });

  it("surfaces proxy exposure warnings even when admin auth is configured", () => {
    setPersistedAdminToken("secret");
    const rotator = new AccountRotator(makeConfig());
    rotator.stopQuotaPolling();
    const status = rotator.getStatus();
    assert.equal(status.security.adminTokenConfigured, true);
    assert.match(status.security.warning || "", /proxy routes are unauthenticated/);
    assert.doesNotMatch(
      status.security.warning || "",
      /TUXEVIL_ROTATOR_ADMIN_TOKEN is not configured/,
    );
  });

  it("does not warn for loopback binds when admin auth is configured", () => {
    setPersistedAdminToken("secret");
    const config = makeConfig();
    config.bindHost = "127.0.0.1";
    const rotator = new AccountRotator(config);
    rotator.stopQuotaPolling();
    const status = rotator.getStatus();
    assert.equal(status.security.adminTokenConfigured, true);
    assert.equal(status.security.warning, null);
  });

  it("supports quota-first policy when configured", () => {
    const config = makeConfig();
    config.routingPolicy = "quota-first";
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    advertiseGoogleModelForRotator(rotator);
    rotator.accounts[0].quota = [
      {
        modelKey: "gemini",
        displayName: "G3.1Pro",
        percentRemaining: 90,
        resetTime: null,
        timerType: "fresh",
      },
    ];
    rotator.accounts[1].quota = [
      {
        modelKey: "gemini",
        displayName: "G3.1Pro",
        percentRemaining: 50,
        resetTime: null,
        timerType: "7d",
      },
    ];
    rotator.accounts[0].healthScore = 0.9;
    rotator.accounts[1].healthScore = 0.9;

    const best = rotator.pickBestModelAccount("gemini-3.1-pro", Date.now(), -1);
    assert.equal(best?.config.email, "a@example.com");
  });

  it("supports hybrid policy and excludes empty token buckets", () => {
    const config = makeConfig();
    config.routingPolicy = "hybrid";
    config.tokenBucketEnabled = true;
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    advertiseGoogleModelForRotator(rotator);
    rotator.accounts[0].quota = [
      {
        modelKey: "gemini",
        displayName: "G3.1Pro",
        percentRemaining: 95,
        resetTime: null,
        timerType: "5h",
      },
    ];
    rotator.accounts[1].quota = [
      {
        modelKey: "gemini",
        displayName: "G3.1Pro",
        percentRemaining: 85,
        resetTime: null,
        timerType: "7d",
      },
    ];
    rotator.accounts[0].healthScore = 0.8;
    rotator.accounts[1].healthScore = 1;
    rotator.accounts[0].tokenBucket.tokens = 0;
    rotator.accounts[1].tokenBucket.tokens = 4;

    const best = rotator.pickBestModelAccount("gemini-3.1-pro", Date.now(), -1);
    assert.equal(best?.config.email, "b@example.com");

    const status = rotator.getStatus();
    assert.equal(
      status.routingDiagnostics.gemini.accounts[0].rejectedReason,
      "token-bucket-empty",
    );
  });

  it("keeps sticky-quota on the active account beyond the request threshold", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.requestsPerRotation = 1;
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.ensureValidToken = async () => {};
    const model = "gemini";
    for (const account of rotator.accounts) {
      account.quota = [
        {
          modelKey: model,
          displayName: "G3.1Pro",
          percentRemaining: 80,
          resetTime: null,
          timerType: "7d",
        },
      ];
    }
    rotator.modelState.set(model, {
      activeAccountIndex: 0,
      stickyAccountIndex: 0,
      quotaAtRotationStart: 80,
      requestsOnActiveAccount: 0,
    });

    const account = await rotator.getActiveAccount(model);
    assert.equal(account?.config.email, "a@example.com");
    rotator.finishRequest(account, model);
    assert.equal(rotator.recordRequest(account, model), false);
    assert.equal(rotator.modelState.get(model).activeAccountIndex, 0);
  });

  it("keeps the sticky-quota account through a short cooldown instead of falling back", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.ensureValidToken = async () => {};
    const model = "gemini";
    for (const account of rotator.accounts) {
      account.quota = [
        {
          modelKey: model,
          displayName: "G3.1Pro",
          percentRemaining: 80,
          resetTime: null,
          timerType: "7d",
        },
      ];
    }
    rotator.modelState.delete(model);
    const initial = await rotator.getActiveAccount(model);
    assert.equal(initial?.config.email, "a@example.com");
    rotator.finishRequest(initial, model);
    assert.equal(rotator.modelState.get(model).stickyAccountIndex, 0);
    rotator.accounts[0].cooldownsByModel[model] = Date.now() + 60_000;

    assert.equal(await rotator.tryGetActiveAccount(model), null);
    assert.equal(rotator.modelState.get(model).stickyAccountIndex, 0);

    rotator.accounts[0].cooldownsByModel[model] = Date.now() - 1;
    const restored = await rotator.getActiveAccount(model);
    assert.equal(restored?.config.email, "a@example.com");
    rotator.finishRequest(restored, model);
    assert.equal(rotator.modelState.get(model).activeAccountIndex, 0);
  });

  it("permanently leaves a sticky account after its quota reaches zero", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.ensureValidToken = async () => {};
    const model = "gemini";
    rotator.accounts[0].quota = [
      {
        modelKey: model,
        displayName: "G3.1Pro",
        percentRemaining: 0,
        resetTime: null,
        timerType: "7d",
      },
    ];
    rotator.accounts[1].quota = [
      {
        modelKey: model,
        displayName: "G3.1Pro",
        percentRemaining: 80,
        resetTime: null,
        timerType: "7d",
      },
    ];
    rotator.modelState.set(model, {
      activeAccountIndex: 0,
      stickyAccountIndex: 0,
      quotaAtRotationStart: 80,
      requestsOnActiveAccount: 3,
    });

    const replacement = await rotator.getActiveAccount(model);
    assert.equal(replacement?.config.email, "b@example.com");
    rotator.finishRequest(replacement, model);
    assert.equal(rotator.modelState.get(model).stickyAccountIndex, 1);
  });

  it("serves one account sequentially under sticky-quota across concurrency and quota drops", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.rotateOnQuotaDrop = 20;
    config.maxConcurrentRequestsPerAccount = 2;
    config.maxConcurrentRequestsPerProjectModel = 2;
    config.accounts.push({
      email: "c@example.com",
      refreshToken: "c",
      projectId: "pc",
      tier: "free",
    });
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.modelState.clear();
    rotator.defaultIndex = 0;
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    const model = "gemini";

    // Account B has higher quota and a 5h timer, C has 7d, A has fresh 80%.
    // Sticky-quota must still pick A first sequentially and drain it completely.
    rotator.accounts[0].quota = [
      { modelKey: model, displayName: "G3.1Pro", percentRemaining: 80, resetTime: null, timerType: "fresh" },
    ];
    rotator.accounts[1].quota = [
      { modelKey: model, displayName: "G3.1Pro", percentRemaining: 100, resetTime: null, timerType: "5h" },
    ];
    rotator.accounts[2].quota = [
      { modelKey: model, displayName: "G3.1Pro", percentRemaining: 95, resetTime: null, timerType: "7d" },
    ];

    const first = await rotator.getActiveAccount(model);
    const second = await rotator.getActiveAccount(model);
    assert.equal(first?.config.email, "a@example.com");
    assert.equal(second?.config.email, "a@example.com");

    // 3rd concurrent request exceeds maxConcurrentRequestsPerAccount=2;
    // sticky-quota must queue for account A instead of spilling onto B or C.
    let thirdSettled = false;
    const thirdPromise = rotator.getActiveAccount(model).then((acc: any) => {
      thirdSettled = true;
      return acc;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(thirdSettled, false);

    rotator.finishRequest(first, model);
    const third = await thirdPromise;
    assert.equal(third?.config.email, "a@example.com");
    rotator.finishRequest(second, model);
    rotator.finishRequest(third, model);

    // Quota drop from 80% -> 40% (40% >= rotateOnQuotaDrop=20) must NOT rotate sticky-quota.
    rotator.accounts[0].quota[0].percentRemaining = 40;
    rotator.pollAccountQuota = async () => true;
    await rotator.pollAllQuotas();
    assert.equal(rotator.modelState.get(model).activeAccountIndex, 0);
    assert.equal(rotator.modelState.get(model).stickyAccountIndex, 0);

    // Only once A reaches 0% does sticky-quota move the pin, and Free accounts go
    // first: C (free) takes over before B (ultra) even though B comes earlier.
    rotator.accounts[0].quota[0].percentRemaining = 0;
    const nextAccount = await rotator.getActiveAccount(model);
    assert.equal(nextAccount?.config.email, "c@example.com");
    rotator.finishRequest(nextAccount, model);
    assert.equal(rotator.modelState.get(model).activeAccountIndex, 2);
    assert.equal(rotator.modelState.get(model).stickyAccountIndex, 2);
  });

  it("serves every Antigravity model from one shared sticky-quota account", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.rotateOnQuotaDrop = 0;
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.modelState.clear();
    rotator.defaultIndex = 1;
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    for (const account of rotator.accounts) {
      account.quota = ["gemini", "claude"].map((modelKey) => ({
        modelKey, displayName: modelKey, percentRemaining: 100, resetTime: null, timerType: "fresh",
      }));
    }
    rotator.accounts[0].quota[1].percentRemaining = 100;
    rotator.accounts[1].quota[0].timerType = "7d";

    const served: string[] = [];
    for (const model of ["gemini", "claude", "gemini", "claude"]) {
      const account = await rotator.getActiveAccount(model);
      served.push(account?.config.email);
      rotator.finishRequest(account, model);
    }
    assert.deepEqual(served, ["b@example.com", "b@example.com", "b@example.com", "b@example.com"]);

    // A short cooldown waits for the shared account instead of switching.
    rotator.accounts[1].cooldownsByModel.gemini = Date.now() + 60_000;
    assert.equal(await rotator.tryGetActiveAccount("gemini"), null);

    // Once it is spent, the replacement takes over every model.
    rotator.accounts[1].cooldownsByModel = {};
    rotator.accounts[1].quota[0].percentRemaining = 0;
    const next = await rotator.getActiveAccount("gemini");
    assert.equal(next?.config.email, "a@example.com");
    rotator.finishRequest(next, "gemini");
    const claude = await rotator.getActiveAccount("claude");
    assert.equal(claude?.config.email, "a@example.com");
    rotator.finishRequest(claude, "claude");

    clearTimeout(rotator.stateSaveTimer);
    rotator.stateSaveTimer = null;
  });

  it("moves sticky-quota to the next account when the daily account cap is reached", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.rotateOnQuotaDrop = 0;
    config.dailyAccountStopRequests = 3;
    config.dailyProjectStopRequests = 1000;
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.modelState.clear();
    rotator.defaultIndex = 0;
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    const model = "gemini";
    for (const account of rotator.accounts) {
      account.dailyRequestCount = 0;
      account.quota = [
        { modelKey: model, displayName: "G3.1Pro", percentRemaining: 100, resetTime: null, timerType: "fresh" },
      ];
    }

    const served: string[] = [];
    for (let i = 0; i < 5; i++) {
      const account = await rotator.getActiveAccount(model);
      served.push(account?.config.email);
      rotator.recordUpstreamAttempt(account);
      rotator.finishRequest(account, model);
    }

    // A serves exactly the cap with quota left, then B takes over and stays.
    assert.deepEqual(served, [
      "a@example.com",
      "a@example.com",
      "a@example.com",
      "b@example.com",
      "b@example.com",
    ]);
    assert.equal(rotator.accounts[0].quota[0].percentRemaining, 100);

    // Keep this test's daily counters out of the shared persisted state.
    clearTimeout(rotator.stateSaveTimer);
    rotator.stateSaveTimer = null;
  });

  it("shifts stickyAccountIndex alongside activeAccountIndex when removing an earlier account", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.accounts.push({
      email: "c@example.com",
      refreshToken: "c",
      projectId: "pc",
      tier: "pro",
    });
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.modelState.clear();
    rotator.defaultIndex = 1;
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    const model = "agy:gemini";
    for (const acc of rotator.accounts) {
      acc.config.provider = "antigravity-agy";
      acc.config.credentials = [{ provider: "antigravity-agy", refreshToken: acc.config.refreshToken }];
      acc.quota = [
        { modelKey: model, displayName: "Gemini Models", providerId: "antigravity-agy", percentRemaining: 65, resetTime: null, timerType: "7d" },
      ];
    }
    rotator.modelState.set(model, {
      activeAccountIndex: 1,
      stickyAccountIndex: 1,
      quotaAtRotationStart: 65,
      requestsOnActiveAccount: 5,
    });

    // Removing index 0 (a@example.com) must shift both active and sticky indices from 1 -> 0 (b@example.com),
    // rather than leaving stickyAccountIndex pointing at c@example.com (index 1) and forcing a premature rotation.
    assert.equal(await rotator.removeAccount("a@example.com"), true);
    assert.equal(rotator.modelState.get(model).activeAccountIndex, 0);
    assert.equal(rotator.modelState.get(model).stickyAccountIndex, 0);

    const next = await rotator.getActiveAccount(model, undefined, "antigravity-agy");
    assert.equal(next?.config.email, "b@example.com");
    rotator.finishRequest(next, model, "antigravity-agy");

    // Removing the currently pinned account clears stickyAccountIndex.
    assert.equal(await rotator.removeAccount("b@example.com"), true);
    assert.equal(rotator.modelState.get(model).stickyAccountIndex, undefined);

    clearTimeout(rotator.stateSaveTimer);
    rotator.stateSaveTimer = null;
  });

  it("prefers partially-drained accounts (lowest quota < 100%) before fresh 100% accounts under sticky-quota", () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.accounts = [
      { email: "spent@example.com", refreshToken: "r0", projectId: "p0", tier: "pro" },
      { email: "fresh100@example.com", refreshToken: "r1", projectId: "p1", tier: "pro" },
      { email: "partial76@example.com", refreshToken: "r2", projectId: "p2", tier: "pro" },
      { email: "partial36@example.com", refreshToken: "r3", projectId: "p3", tier: "pro" },
      { email: "partial48@example.com", refreshToken: "r4", projectId: "p4", tier: "pro" },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    const model = "agy:gemini";
    const quotas = [0, 100, 76, 36, 48];
    rotator.accounts.forEach((acc: any, idx: number) => {
      acc.config.provider = "antigravity-agy";
      acc.config.credentials = [{ provider: "antigravity-agy", refreshToken: acc.config.refreshToken }];
      acc.quota = [
        {
          modelKey: model,
          displayName: "Gemini Models",
          providerId: "antigravity-agy",
          percentRemaining: quotas[idx],
          resetTime: null,
          timerType: "7d",
        },
      ];
    });

    // When index 0 is exhausted, pick the lowest partially-drained Pro account (36%),
    // not fresh100@example.com (index 1) or partial76@example.com (index 2).
    const picked = rotator.pickBestModelAccount(model, Date.now(), 0);
    assert.equal(picked?.config.email, "partial36@example.com");

    // Once all partially-drained accounts are at 0%, fall back to the first 100% account in circular order.
    rotator.accounts[2].quota[0].percentRemaining = 0;
    rotator.accounts[3].quota[0].percentRemaining = 0;
    rotator.accounts[4].quota[0].percentRemaining = 0;
    const fallback = rotator.pickBestModelAccount(model, Date.now(), 0);
    assert.equal(fallback?.config.email, "fresh100@example.com");

    clearTimeout(rotator.stateSaveTimer);
    rotator.stateSaveTimer = null;
  });

  for (const { scenario, switchMs, replies, expected, status } of [
    { scenario: "pool key", switchMs: 60_000, replies: ["bare", "ok"], expected: [0, 0], status: 200 },
    { scenario: "retry", switchMs: 0, replies: ["bare", "ok"], expected: [0, 0], status: 200 },
    { scenario: "deferred", switchMs: 60_000, replies: ["deferred", "ok"], expected: [0, 0], status: 200 },
    { scenario: "persistent", switchMs: 60_000, replies: ["bare", "bare", "bare"], expected: [0, 0, 0], status: 429 },
    { scenario: "abort", switchMs: 0, replies: ["bare"], expected: [0], status: 499 },
    { scenario: "disabled", switchMs: 0, replies: ["bare"], expected: [0], status: 503 },
    { scenario: "reset", switchMs: 60_000, replies: ["reset", "ok"], expected: [0, 1], status: 200 },
    { scenario: "retry then reset", switchMs: 0, replies: ["bare", "reset", "ok"], expected: [0, 0, 1], status: 200 },
  ]) {
    it(`AGY 429 switches accounts only with a timed reset: ${scenario}`, async (t) => {
      const { agyModelCatalog } = await import("../src/providers/antigravity-agy/catalog.js");
      const providerId = "antigravity-agy";
      const pool = "agy:gemini";
      const model = scenario === "pool key" ? pool : "gemini-helium-xhigh";
      const config = makeConfig();
      config.routingPolicy = "sticky-quota";
      config.accountSwitchCooldownMs = switchMs;
      config.streamRecoveryMaxRetries = 2;
      config.accounts = ["first", "backup"].map((name) => ({
        email: `${name}-${switchMs}@agy.test`, provider: providerId,
        credentials: [{ provider: providerId, providerAccountId: name, refreshToken: name }],
      }));
      const rotator = new AccountRotator(config) as any;
      rotator.stopQuotaPolling();
      rotator.modelState.clear();
      rotator.saveState = async () => {};
      const entry = { id: "gemini-helium-xhigh", modelEnum: "gemini-helium-xhigh", displayName: "gemini-helium-xhigh", contextWindow: 1_000_000, quotaPool: pool };
      agyModelCatalog.updateModels([entry]);
      rotator.setAgyModels([entry.id]);
      const [first, backup] = rotator.accounts;
      for (const account of rotator.accounts) {
        agyModelCatalog.setAccountModels(getAccountIdentity(account), [entry]);
        account.quota = [{ modelKey: pool, displayName: pool, providerId, percentRemaining: account === first ? 58 : 100, resetTime: null, timerType: "5h" }];
      }
      const adapter = getProviderAdapter(providerId);
      const attempts: string[] = [];
      t.mock.method(adapter, "ensureValidToken", async () => {});
      const controller = new AbortController();
      const { AgyRpcError } = await import("../src/providers/antigravity-agy/ls-client.js");
      const bare = "Resource has been exhausted (e.g. check quota).";
      const reset = "Individual quota reached. Resets in 167h40m3s.";
      t.mock.method(adapter, "forwardRequest", async (account: AccountRuntime) => {
        attempts.push(account.config.email);
        const reply = replies[attempts.length - 1];
        if (reply === "deferred") {
          const response = new Response(new ReadableStream({
            start(stream) {
              stream.enqueue(new TextEncoder().encode(": keepalive\n\n"));
            },
            pull(stream) {
              stream.error(new AgyRpcError("resource_exhausted", bare));
            },
          }));
          return { response, endpoint: "mock" };
        }
        const response = reply === "ok"
          ? new Response("ok")
          : Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: reply === "reset" ? reset : bare } }, { status: 429 });
        return { response, endpoint: "mock" };
      });
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
      try {
        const pending = withRotation(rotator, model, {}, { project: "", model, providerId, request: {} }, (res) => res.text(), controller.signal);
        await flush();
        assert.deepEqual(attempts, [first.config.email]);
        assert.equal(first.inFlightRequests + backup.inFlightRequests, 0);
        if (scenario !== "reset") {
          assert.equal(first.quota[0].percentRemaining, 58);
          assert.equal(first.cooldownsByModel[pool], undefined);
          assert.equal(rotator.modelState.get(pool).activeAccountIndex, 0);
          assert.equal(rotator.hasPendingSwitchCooldown(model, providerId), false);
        }
        if (scenario === "abort") controller.abort();
        if (scenario === "disabled") first.disabled = true;
        if (scenario === "deferred") {
          // Another request moved the pool while this one was waiting.
          rotator.modelState.get(pool).activeAccountIndex = 1;
          rotator.modelState.get(pool).stickyAccountIndex = 1;
        }
        t.mock.timers.tick(59_999);
        await flush();
        assert.deepEqual(attempts, [first.config.email]);
        t.mock.timers.tick(1);
        await flush();
        if (scenario === "persistent") {
          assert.deepEqual(attempts, [first.config.email, first.config.email]);
          t.mock.timers.tick(60_000);
        }
        const outcome = await pending;
        assert.deepEqual(attempts, expected.map((idx) => rotator.accounts[idx].config.email));
        assert.equal(outcome.ok ? 200 : outcome.status, status);
        if (status === 429) assert.equal(!outcome.ok && outcome.retryAfterMs, 60_000);
        if (scenario === "deferred") assert.equal(rotator.modelState.get(pool).activeAccountIndex, 1);
        assert.equal(first.quota[0].percentRemaining, replies.includes("reset") ? 0 : 58);
        assert.equal(backup.quota[0].percentRemaining, 100);
        assert.equal(first.inFlightRequests + backup.inFlightRequests, 0);
      } finally {
        controller.abort();
        clearTimeout(rotator.stateSaveTimer);
        rotator.clearRequestWaiterWake();
        agyModelCatalog.clearForTest();
      }
    });
  }

  it("enforces accountSwitchCooldownMs before switching to a different account on the same provider", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.accountSwitchCooldownMs = 60_000;
    config.accounts = [
      { email: "first@agy.test", refreshToken: "r0", projectId: "p0", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r0" }] },
      { email: "second@agy.test", refreshToken: "r1", projectId: "p1", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r1" }] },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    const model = "agy:gemini";
    for (const acc of rotator.accounts) {
      acc.quota = [
        { modelKey: model, displayName: "Gemini Models", providerId: "antigravity-agy", percentRemaining: 50, resetTime: null, timerType: "7d" },
      ];
    }

    // Account 0 starts serving and finishes normally; same account can serve again immediately.
    const first = await rotator.getActiveAccount(model, undefined, "antigravity-agy");
    assert.equal(first?.config.email, "first@agy.test");
    rotator.finishRequest(first, model, "antigravity-agy");
    const sameAgain = await rotator.getActiveAccount(model, undefined, "antigravity-agy");
    assert.equal(sameAgain?.config.email, "first@agy.test");
    rotator.finishRequest(sameAgain, model, "antigravity-agy");

    // Account 0 hits 429 exhaustion: switching to Account 1 within 60s must be blocked.
    rotator.markExhausted(rotator.accounts[0], model, 3 * 3600_000, "Individual quota reached", {
      providerId: "antigravity-agy",
      zeroQuotaDisplay: true,
    });
    const blocked = await rotator.rotateToNext(model, rotator.accounts[0], "antigravity-agy");
    assert.equal(blocked, null, "must not switch immediately to another account within 60s");
    const retryAfter = rotator.getRetryAfterMs(model, "antigravity-agy");
    assert.ok(retryAfter > 50_000 && retryAfter <= 60_000, `expected ~60s retryAfter, got ${retryAfter}`);

    // Once 61 seconds have elapsed since account 0's last activity on agy:gemini, switching to account 1 succeeds.
    rotator.lastProviderActivity.set(model, {
      accountId: rotator.lastProviderActivity.get(model).accountId,
      email: "first@agy.test",
      at: Date.now() - 61_000,
    });
    const switched = await rotator.getActiveAccount(model, undefined, "antigravity-agy");
    assert.equal(switched?.config.email, "second@agy.test");
    rotator.finishRequest(switched, model, "antigravity-agy");

    clearTimeout(rotator.stateSaveTimer);
    rotator.stateSaveTimer = null;
  });

  it("scopes accountSwitchCooldownMs independently between agy:gemini and agy:claude pools", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.accountSwitchCooldownMs = 60_000;
    config.accounts = [
      { email: "gem-only@agy.test", refreshToken: "r0", projectId: "p0", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r0" }] },
      { email: "claude-only@agy.test", refreshToken: "r1", projectId: "p1", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r1" }] },
      { email: "backup@agy.test", refreshToken: "r2", projectId: "p2", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r2" }] },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    const now = Date.now();
    const isoInHours = (h: number) => new Date(now + h * 3600_000).toISOString();
    rotator.accounts[0].quota = [
      { modelKey: "agy:gemini", displayName: "AGY Gemini", providerId: "antigravity-agy", percentRemaining: 70, resetTime: isoInHours(6), timerType: "7d", windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 70, resetTime: isoInHours(6), durationMs: 7 * 24 * 3600_000, active: true }] },
      { modelKey: "agy:claude", displayName: "AGY Claude", providerId: "antigravity-agy", percentRemaining: 0, resetTime: isoInHours(24), timerType: "7d" },
    ];
    rotator.accounts[1].quota = [
      { modelKey: "agy:gemini", displayName: "AGY Gemini", providerId: "antigravity-agy", percentRemaining: 0, resetTime: isoInHours(24), timerType: "7d" },
      { modelKey: "agy:claude", displayName: "AGY Claude", providerId: "antigravity-agy", percentRemaining: 40, resetTime: isoInHours(2), timerType: "7d", windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 40, resetTime: isoInHours(2), durationMs: 7 * 24 * 3600_000, active: true }] },
    ];
    rotator.accounts[2].quota = [
      { modelKey: "agy:gemini", displayName: "AGY Gemini", providerId: "antigravity-agy", percentRemaining: 90, resetTime: isoInHours(48), timerType: "7d", windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 90, resetTime: isoInHours(48), durationMs: 7 * 24 * 3600_000, active: true }] },
      { modelKey: "agy:claude", displayName: "AGY Claude", providerId: "antigravity-agy", percentRemaining: 90, resetTime: isoInHours(48), timerType: "7d", windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 90, resetTime: isoInHours(48), durationMs: 7 * 24 * 3600_000, active: true }] },
    ];

    try {
      // Serving agy:gemini on gem-only@agy.test must NOT block agy:claude on claude-only@agy.test.
      const gem = await rotator.getActiveAccount("agy:gemini", undefined, "antigravity-agy");
      assert.equal(gem?.config.email, "gem-only@agy.test");
      rotator.finishRequest(gem, "agy:gemini", "antigravity-agy");

      const cla = await rotator.getActiveAccount("agy:claude", undefined, "antigravity-agy");
      assert.equal(cla?.config.email, "claude-only@agy.test");
      rotator.finishRequest(cla, "agy:claude", "antigravity-agy");

      // Switching within agy:gemini still enforces the 60s switch cooldown.
      rotator.markExhausted(rotator.accounts[0], "agy:gemini", 3 * 3600_000, "Quota reached", {
        providerId: "antigravity-agy",
        zeroQuotaDisplay: true,
      });
      const blockedGemSwitch = await rotator.rotateToNext("agy:gemini", rotator.accounts[0], "antigravity-agy");
      assert.equal(blockedGemSwitch, null);
      assert.equal(rotator.hasPendingSwitchCooldown("agy:gemini", "antigravity-agy"), true);
      assert.equal(rotator.hasPendingSwitchCooldown("agy:claude", "antigravity-agy"), false);
    } finally {
      clearTimeout(rotator.stateSaveTimer);
      rotator.stateSaveTimer = null;
      rotator.clearRequestWaiterWake?.();
    }
  });

  it("does not enforce accountSwitchCooldownMs when switching from an account lacking model access", async () => {
    const { agyModelCatalog } = await import("../src/providers/antigravity-agy/catalog.js");
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.accountSwitchCooldownMs = 60_000;
    config.accounts = [
      { email: "no-neon@agy.test", refreshToken: "r0", projectId: "p0", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", providerAccountId: "sub-0", refreshToken: "r0" }] },
      { email: "has-neon@agy.test", refreshToken: "r1", projectId: "p1", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", providerAccountId: "sub-1", refreshToken: "r1" }] },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    const hydroEntry = { id: "gemini-4-hydrogen-xhigh", modelEnum: "gemini-4-hydrogen-xhigh", displayName: "Hydrogen", contextWindow: 1_000_000, quotaPool: "agy:gemini" };
    const neonEntry = { id: "gemini-4-neon-xhigh", modelEnum: "gemini-4-neon-xhigh", displayName: "Neon", contextWindow: 1_000_000, quotaPool: "agy:gemini" };
    const now = Date.now();
    const isoInHours = (h: number) => new Date(now + h * 3600_000).toISOString();

    try {
      agyModelCatalog.updateModels([hydroEntry, neonEntry]);
      agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[0]), [hydroEntry]);
      agyModelCatalog.setAccountModels(getAccountIdentity(rotator.accounts[1]), [hydroEntry, neonEntry]);
      rotator.accounts[0].quota = [
        { modelKey: "agy:gemini", displayName: "AGY Gemini", providerId: "antigravity-agy", percentRemaining: 40, resetTime: isoInHours(4), timerType: "7d", windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 40, resetTime: isoInHours(4), durationMs: 7 * 24 * 3600_000, active: true }] },
      ];
      rotator.accounts[1].quota = [
        { modelKey: "agy:gemini", displayName: "AGY Gemini", providerId: "antigravity-agy", percentRemaining: 90, resetTime: isoInHours(24), timerType: "7d", windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 90, resetTime: isoInHours(24), durationMs: 7 * 24 * 3600_000, active: true }] },
      ];

      const h1 = await rotator.getActiveAccount("gemini-4-hydrogen-xhigh", undefined, "antigravity-agy");
      assert.equal(h1?.config.email, "no-neon@agy.test");
      rotator.finishRequest(h1, "agy:gemini", "antigravity-agy");

      // Account 0 gets exhausted right after serving hydrogen.
      rotator.markExhausted(rotator.accounts[0], "gemini-4-hydrogen-xhigh", 3 * 3600_000, "Quota reached", {
        providerId: "antigravity-agy",
        zeroQuotaDisplay: true,
      });

      // Another hydrogen request MUST still wait out account 0's 60s switch cooldown.
      const blockedHydro = await rotator.rotateToNext("gemini-4-hydrogen-xhigh", rotator.accounts[0], "antigravity-agy");
      assert.equal(blockedHydro, null);

      // But neon (never supported by account 0) routes immediately to has-neon@agy.test without waiting 60s.
      const neon = await rotator.getActiveAccount("gemini-4-neon-xhigh", undefined, "antigravity-agy");
      assert.equal(neon?.config.email, "has-neon@agy.test");
      rotator.finishRequest(neon, "agy:gemini", "antigravity-agy");

      // When every remaining account is exhausted, rotateToNext clears any stale pending switch cooldown.
      rotator.markExhausted(rotator.accounts[1], "gemini-4-hydrogen-xhigh", 3 * 3600_000, "Quota reached", {
        providerId: "antigravity-agy",
        zeroQuotaDisplay: true,
      });
      const exhaustedAll = await rotator.rotateToNext("gemini-4-hydrogen-xhigh", rotator.accounts[0], "antigravity-agy");
      assert.equal(exhaustedAll, null);
      assert.equal(rotator.hasPendingSwitchCooldown("gemini-4-hydrogen-xhigh", "antigravity-agy"), false);
    } finally {
      agyModelCatalog.clearForTest();
      clearTimeout(rotator.stateSaveTimer);
      rotator.stateSaveTimer = null;
      rotator.clearRequestWaiterWake?.();
    }
  });

  it("adds jitter and idle backoff to quota polling schedule", () => {
    const config = makeConfig();
    config.quotaPollIntervalMs = 300_000;
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();

    // Active/missing-initial-quota accounts use base interval with jitter [0.85, 1.20].
    rotator.accounts[0].quota = [];
    const activeLow = rotator.computeNextQuotaPollDelayMs(300_000, Date.now(), () => 0);
    const activeHigh = rotator.computeNextQuotaPollDelayMs(300_000, Date.now(), () => 1);
    assert.equal(activeLow, 255_000);
    assert.equal(activeHigh, 360_000);

    // Idle accounts with populated quota back off 2x after 15m (capped at 30m).
    const now = Date.now();
    for (const acc of rotator.accounts) {
      acc.quota = [
        { modelKey: "gemini", displayName: "G3.1Pro", percentRemaining: 100, resetTime: null, timerType: "fresh" },
      ];
      acc.lastUsed = now - 20 * 60_000;
    }
    const idle2x = rotator.computeNextQuotaPollDelayMs(300_000, now, () => 0.5);
    assert.equal(idle2x, Math.round(600_000 * 1.025));

    // After 60m idle, backs off 4x (capped at 30m).
    for (const acc of rotator.accounts) {
      acc.lastUsed = now - 90 * 60_000;
    }
    const idle4x = rotator.computeNextQuotaPollDelayMs(300_000, now, () => 0.5);
    assert.equal(idle4x, Math.round(1_200_000 * 1.025));
  });

  it("uses circular account order for sequential-quota", () => {
    const config = makeConfig();
    config.routingPolicy = "sequential-quota";
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    const model = "gemini";
    rotator.accounts[0].quota = [
      {
        modelKey: model,
        displayName: "G3.1Pro",
        percentRemaining: 1,
        resetTime: null,
        timerType: "fresh",
      },
    ];
    rotator.accounts[1].quota = [
      {
        modelKey: model,
        displayName: "G3.1Pro",
        percentRemaining: 99,
        resetTime: null,
        timerType: "7d",
      },
    ];

    assert.equal(
      rotator.pickBestModelAccount(model, Date.now(), -1)?.config.email,
      "a@example.com",
    );
    assert.equal(
      rotator.pickBestModelAccount(model, Date.now(), 0)?.config.email,
      "b@example.com",
    );
  });

  it("exposes the health score components in routing diagnostics", () => {
    const rotator = new AccountRotator(makeConfig()) as any;
    rotator.stopQuotaPolling();
    const account = rotator.accounts[0];
    account.quota = [
      {
        modelKey: "gemini",
        displayName: "G3.1Pro",
        percentRemaining: 50,
        resetTime: null,
        timerType: "7d",
      },
    ];
    account.consecutiveErrors = 2;
    account.cooldownsByModel = { "gemini-3.1-pro": Date.now() + 1000 };
    rotator.refreshHealthScores();

    const diagnostic =
      rotator.getStatus().routingDiagnostics["gemini-3.1-pro"].accounts[0];
    assert.deepEqual(diagnostic.healthBreakdown, {
      quotaComponent: 0.5,
      errorPenalty: 0.2,
      cooldownPenalty: 0.1,
      availabilityPenalty: 0,
      score: 0.2,
    });
    assert.equal(diagnostic.healthScore, 0.2);
  });

  it("accepts plus as a first-class account tier", async () => {
    const rotator = new AccountRotator(makeConfig());
    rotator.stopQuotaPolling();
    const changed = await rotator.setAccountTier("a@example.com", "plus");
    assert.equal(changed, true);
    assert.equal(rotator.getConfig().accounts[0].tier, "plus");
    assert.equal(rotator.getStatus().accounts[0].tier, "plus");
  });

  it("keeps tier-first preference for concurrent requests", async () => {
    const config = makeConfig();
    config.routingPolicy = "tier-first";
    config.maxConcurrentRequestsPerAccount = 5;
    config.maxConcurrentRequestsPerProjectModel = 5;
    config.accounts = [
      {
        email: "plus@example.com",
        refreshToken: "plus-refresh",
        projectId: "plus-project",
        tier: "plus",
      },
      {
        email: "free@example.com",
        refreshToken: "free-refresh",
        projectId: "free-project",
        tier: "free",
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    advertiseGoogleModelForRotator(rotator, "gemini-3.8-flash-high");
    rotator.ensureValidTokenForModel = async () => {};
    rotator.modelState.delete("gemini");
    rotator.defaultIndex = 0;
    for (const account of rotator.accounts) {
      account.quota = [
        {
          modelKey: "gemini",
          displayName: "G3.1Pro",
          percentRemaining: 80,
          resetTime: null,
          timerType: "7d",
        },
      ];
    }

    const first = await rotator.getActiveAccount("gemini-3.8-flash-high");
    assert.equal(first?.config.email, "plus@example.com");
    const second = await rotator.getActiveAccount("gemini-3.8-flash-high");
    assert.equal(
      second?.config.email,
      "plus@example.com",
      "an eligible Plus account must remain preferred over a less-loaded Free account",
    );

    rotator.finishRequest(first, "gemini-3.8-flash-high");
    rotator.finishRequest(second, "gemini-3.8-flash-high");
  });

  it("re-evaluates a persisted lower-tier assignment when tier-first is idle", async () => {
    const config = makeConfig();
    config.routingPolicy = "tier-first";
    config.maxConcurrentRequestsPerAccount = 5;
    config.maxConcurrentRequestsPerProjectModel = 5;
    config.accounts = [
      {
        email: "free@example.com",
        refreshToken: "free-refresh",
        projectId: "free-project",
        tier: "free",
      },
      {
        email: "plus@example.com",
        refreshToken: "plus-refresh",
        projectId: "plus-project",
        tier: "plus",
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    advertiseGoogleModelForRotator(rotator, "gemini-3.8-flash-high");
    rotator.ensureValidTokenForModel = async () => {};
    rotator.defaultIndex = 0;
    rotator.modelState.set("gemini", {
      activeAccountIndex: 0,
      quotaAtRotationStart: 80,
      requestsOnActiveAccount: 0,
    });
    for (const account of rotator.accounts) {
      account.quota = [
        {
          modelKey: "gemini",
          displayName: "G3.1Pro",
          percentRemaining: 80,
          resetTime: null,
          timerType: "7d",
        },
      ];
    }

    const selected = await rotator.getActiveAccount("gemini-3.8-flash-high");
    assert.equal(
      selected?.config.email,
      "plus@example.com",
      "an idle tier-first request must replace a persisted Free assignment when Plus is eligible",
    );

    rotator.finishRequest(selected, "gemini-3.8-flash-high");
  });

  it("debounces model assignment state writes on the request path", async () => {
    const rotator = new AccountRotator(makeConfig()) as any;
    rotator.stopQuotaPolling();
    rotator.modelState.set("gemini-3.1-pro", {
      activeAccountIndex: 0,
      quotaAtRotationStart: -1,
      requestsOnActiveAccount: 0,
    });
    let saves = 0;
    rotator.saveState = () => {
      saves++;
    };

    rotator.countModelAssignment("gemini-3.1-pro");
    assert.equal(
      rotator.modelState.get("gemini-3.1-pro").requestsOnActiveAccount,
      1,
    );
    assert.equal(saves, 0);

    await rotator.flushPendingStateSave();
    assert.equal(saves, 1);
  });

  it("debounces upstream-attempt state writes on the request path", async () => {
    const rotator = new AccountRotator(makeConfig()) as any;
    rotator.stopQuotaPolling();
    let saves = 0;
    rotator.saveState = () => {
      saves++;
    };
    // Earlier tests in this file may have persisted counters for these accounts.
    rotator.accounts[0].dailyRequestCount = 0;
    rotator.projectRequests = {};

    rotator.recordUpstreamAttempt(rotator.accounts[0]);
    assert.equal(rotator.accounts[0].dailyRequestCount, 1);
    assert.equal(rotator.projectRequests.pa, 1);
    assert.equal(saves, 0);

    await rotator.flushPendingStateSave();
    assert.equal(saves, 1);
  });

  it("marks positive-quota accounts as exhausted once local daily safety budget is spent", () => {
    const rotator = new AccountRotator(makeConfig()) as any;
    rotator.stopQuotaPolling();
    advertiseGoogleModelForRotator(rotator, "gemini-4-hydrogen-high");
    for (const account of rotator.accounts) {
      account.quota = [
        {
          modelKey: "gemini",
          displayName: "G3.1Pro",
          percentRemaining: 44,
          resetTime: null,
          timerType: "5h",
        },
      ];
      account.dailyRequestCount = 350;
    }

    const best = rotator.pickBestModelAccount("gemini-4-hydrogen-high", Date.now(), -1);
    assert.equal(best, null);
    rotator.modelState.set("gemini-4-hydrogen-high", { activeAccountIndex: 0, quotaAtRotationStart: 44, requestsOnActiveAccount: 0 });

    const status = rotator.getStatus();
    assert.equal(status.accounts[0].status, "exhausted");
    assert.equal(status.accounts[0].dailyRequestCount, 350);
    assert.equal(
      status.routingDiagnostics["gemini-4-hydrogen-high"].accounts[0].rejectedReason,
      "daily-account-stop",
    );
    assert.match(
      status.routingDiagnostics["gemini-4-hydrogen-high"].reason,
      /daily account budget exhausted/,
    );
    const retryAfterMs = rotator.getRetryAfterMs("gemini-4-hydrogen-high");
    assert.ok(retryAfterMs > 0);
    assert.ok(retryAfterMs <= 24 * 60 * 60 * 1000);
  });

  it("omits deprecated Antigravity models from routing diagnostics", () => {
    const rotator = new AccountRotator(makeConfig()) as any;
    rotator.stopQuotaPolling();
    for (const model of ["claude-opus-4-6-thinking", "gemini-4-argon-high", "gemini-2.5-pro"]) {
      rotator.modelState.set(model, { activeAccountIndex: 0, quotaAtRotationStart: -1, requestsOnActiveAccount: 0 });
    }
    rotator.accounts[0].cooldownsByModel["gemini-pro-agent"] = Date.now() + 60_000;

    const status = rotator.getStatus();
    for (const model of ["claude-opus-4-6-thinking", "gemini-4-argon-high", "gemini-2.5-pro", "gemini-pro-agent"]) {
      assert.equal(status.routingDiagnostics[model], undefined, model);
    }
  });

  it("prioritizes daily safety stops in diagnostics even when earlier accounts have zero quota", () => {
    const config = makeConfig();
    config.accounts = [
      {
        email: "zero-1@example.com",
        refreshToken: "a",
        projectId: "p1",
        tier: "free",
      },
      {
        email: "zero-2@example.com",
        refreshToken: "b",
        projectId: "p2",
        tier: "free",
      },
      {
        email: "zero-3@example.com",
        refreshToken: "c",
        projectId: "p3",
        tier: "free",
      },
      {
        email: "budget@example.com",
        refreshToken: "d",
        projectId: "p4",
        tier: "free",
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    advertiseGoogleModelForRotator(rotator);
    for (const account of rotator.accounts.slice(0, 3)) {
      account.quota = [
        {
          modelKey: "gemini",
          displayName: "G3.1Pro",
          percentRemaining: 0,
          resetTime: null,
          timerType: "7d",
        },
      ];
    }
    rotator.accounts[3].quota = [
      {
        modelKey: "gemini",
        displayName: "G3.1Pro",
        percentRemaining: 44,
        resetTime: null,
        timerType: "5h",
      },
    ];
    rotator.accounts[3].dailyRequestCount = 350;

    const reason = rotator.getStatus().routingDiagnostics.gemini.reason;
    assert.match(reason, /daily account budget exhausted/);
    assert.match(reason, /quota is exhausted for this model/);
    assert.ok(
      reason.indexOf("daily account budget exhausted") <
        reason.indexOf("quota is exhausted for this model"),
    );
  });

  it("keeps dual accounts (google + ollama) eligible for google pools", () => {
    const config = makeConfig();
    config.accounts = [
      {
        email: "dual@example.com",
        credentials: [
          { provider: "google-antigravity", refreshToken: "g" },
          { provider: "ollama", apiKey: "o" },
        ],
        projectId: "pd",
        tier: "free",
      },
      {
        email: "google-only@example.com",
        provider: "google-antigravity",
        refreshToken: "g2",
        projectId: "pg",
        tier: "free",
      },
      {
        email: "ollama-only@example.com",
        provider: "ollama",
        apiKey: "o2",
        projectId: "po",
        tier: "free",
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();

    function quota(modelKey: string) {
      return [
        {
          modelKey,
          displayName: modelKey,
          percentRemaining: 100,
          resetTime: null,
          timerType: "7d",
        },
      ];
    }
    for (const account of rotator.accounts) {
      account.quota = [...quota("claude"), ...quota("session")];
      account.healthScore = 1;
    }

    function allowed(modelKey: string): string | null {
      const available = rotator.accounts
        .filter((a: any) => rotator.isProviderEligibleForKey(a, modelKey))
        .map((a: any) => a.config.email);
      return available[0] ?? null;
    }

    const now = Date.now();
    const claudeBest = rotator.pickBestModelAccount("claude", now, -1);
    assert.equal(allowed("claude"), "dual@example.com");
    assert.equal(claudeBest?.config.email, "dual@example.com");

    const sessionBest = rotator.pickBestModelAccount("session", now, -1);
    assert.equal(sessionBest?.config.email, "dual@example.com");
    assert.equal(allowed("session"), "dual@example.com");
  });

  it("keeps the sibling Ollama credential eligible after a Google 403 invalidates only google-antigravity", async () => {
    const config = makeConfig();
    config.accounts = [
      {
        email: "dual-403@example.com",
        credentials: [
          { provider: "google-antigravity", refreshToken: "g", projectId: "pg" },
          { provider: "ollama", apiKey: "o" },
        ],
        tier: "pro",
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    advertiseGoogleModelForRotator(rotator, "gemini-3.1-pro");
    const account = rotator.accounts[0];
    account.accessToken = "google-access-token";
    account.tokenExpires = Date.now() + 60_000;
    account.healthScore = 1;
    const googlePool = rotator.resolveQuotaModelKeyForDisplay?.("gemini-3.1-pro") ?? "gemini";
    account.quota = [googlePool, "session"].map((modelKey: string) => ({
      modelKey,
      displayName: modelKey,
      providerId: modelKey === "session" ? "ollama" : "google-antigravity",
      percentRemaining: 100,
      resetTime: null,
      timerType: "7d",
    }));

    let hits = 0;
    let tosMode = false;
    const upstream = createServer((req, res) => {
      hits++;
      req.resume();
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: tosMode
            ? "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product."
            : "Resource not accessible by integration",
        },
      }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const { port } = upstream.address() as AddressInfo;
    const endpoints = ANTIGRAVITY_ENDPOINTS as unknown as string[];
    const savedEndpoints = [...endpoints];
    endpoints.splice(0, endpoints.length, `http://127.0.0.1:${port}`);

    try {
      const now = Date.now();
      assert.equal(rotator.pickBestModelAccount("session", now, -1)?.config.email, "dual-403@example.com");
      const outcome = await withRotation(
        rotator,
        "gemini-3.1-pro",
        {},
        { project: "pg", model: "gemini-3.1-pro", request: {} },
        async () => "unreachable",
      );
      assert.equal(outcome.ok, false);
      assert.equal(hits, 1, "the Google request reached the upstream once");
      assert.equal(account.flagged, false, "generic 403 must not quarantine the whole account");
      assert.ok(account.invalidProviders?.["google-antigravity"], "google-antigravity is invalidated");
      assert.equal(account.invalidProviders?.ollama, undefined, "ollama credential stays valid");
      assert.equal(
        rotator.pickBestModelAccount("session", Date.now(), -1)?.config.email,
        "dual-403@example.com",
        "sibling Ollama pool remains eligible",
      );
      assert.equal(rotator.pickBestModelAccount(googlePool, Date.now(), -1), null);

      // Antigravity ToS sanction quarantines only the Antigravity provider (real rotator).
      tosMode = true;
      delete account.invalidProviders;
      account.inFlightRequests = 0;
      account.inFlightByModel = {};
      advertiseGoogleModelForRotator(rotator, "gemini-3.1-pro");
      const tosOutcome = await withRotation(
        rotator,
        "gemini-3.1-pro",
        {},
        { project: "pg", model: "gemini-3.1-pro", request: {} },
        async () => "unreachable",
      );
      assert.equal(hits, 2, `ToS request reached upstream: ${JSON.stringify(tosOutcome).slice(0, 200)}`);
      assert.equal(account.flagged, false, "ToS sanction must not flag the whole account");
      const tosQuarantine = account.quarantinedProviders?.["google-antigravity"];
      assert.ok(tosQuarantine, "google-antigravity is quarantined after the ToS sanction");
      assert.match(tosQuarantine.reason, /^Quarantined after 403 \(generation\): .*violation of Terms of Service/);
      assert.equal(account.invalidProviders?.["google-antigravity"], tosQuarantine.reason);
      assert.equal(account.invalidProviders?.ollama, undefined, "ollama credential stays valid after the ToS sanction");
      assert.equal(
        rotator.pickBestModelAccount("session", Date.now(), -1)?.config.email,
        "dual-403@example.com",
        "sibling Ollama pool remains eligible after the ToS sanction",
      );
      assert.equal(rotator.pickBestModelAccount(googlePool, Date.now(), -1), null);
    } finally {
      endpoints.splice(0, endpoints.length, ...savedEndpoints);
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("skips ollama accounts when weekly quota is 0% even if session quota is >0%", () => {
    const config = makeConfig();
    config.accounts = [
      {
        email: "exhausted-weekly@example.com",
        provider: "ollama",
        apiKey: "o1",
        tier: "free",
      },
      {
        email: "fresh-ollama@example.com",
        provider: "ollama",
        apiKey: "o2",
        tier: "free",
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();

    // Account 1: weekly=0% (exhausted), session=50% (still shows remaining)
    rotator.accounts[0].quota = [
      {
        modelKey: "session",
        displayName: "Session",
        percentRemaining: 50,
        resetTime: new Date(Date.now() + 3_600_000).toISOString(),
        timerType: "5h",
        providerId: "ollama",
      },
      {
        modelKey: "weekly",
        displayName: "Weekly",
        percentRemaining: 0,
        resetTime: new Date(Date.now() + 86_400_000).toISOString(),
        timerType: "7d",
        providerId: "ollama",
      },
    ];
    rotator.accounts[0].healthScore = 1;

    // Account 2: both pools healthy
    rotator.accounts[1].quota = [
      {
        modelKey: "session",
        displayName: "Session",
        percentRemaining: 80,
        resetTime: new Date(Date.now() + 3_600_000).toISOString(),
        timerType: "5h",
        providerId: "ollama",
      },
      {
        modelKey: "weekly",
        displayName: "Weekly",
        percentRemaining: 60,
        resetTime: new Date(Date.now() + 86_400_000).toISOString(),
        timerType: "7d",
        providerId: "ollama",
      },
    ];
    rotator.accounts[1].healthScore = 1;

    const now = Date.now();
    const best = rotator.pickBestModelAccount("session", now, -1);
    assert.equal(
      best?.config.email,
      "fresh-ollama@example.com",
      "should skip account with weekly=0% even when session>0%",
    );

    // Also: if BOTH accounts have weekly=0%, neither should be selected
    rotator.accounts[1].quota[1].percentRemaining = 0;
    const bestNone = rotator.pickBestModelAccount("session", now, -1);
    assert.equal(
      bestNone,
      null,
      "should return null when all ollama accounts have weekly=0%",
    );
  });

  it("arms the model breaker on plain 429s but not on quota exhaustion", () => {
    const config = makeConfig();
    config.accounts.push({
      email: "c@example.com",
      refreshToken: "c",
      projectId: "pc",
      tier: "free",
    });
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    const now = Date.now();
    const cooldownMs = 60_000;

    rotator.recordProvider429(rotator.accounts[0], "claude", cooldownMs, true);
    rotator.recordProvider429(rotator.accounts[1], "claude", cooldownMs, true);
    assert.equal(
      rotator.modelBreakers["claude"] ?? 0,
      0,
      "quota exhaustion must not arm the model breaker",
    );

    rotator.recordProvider429(rotator.accounts[0], "claude", cooldownMs, false);
    rotator.recordProvider429(
      rotator.accounts[1],
      "claude",
      cooldownMs * 2,
      false,
    );
    assert.equal(
      rotator.modelBreakers["claude"] ?? 0,
      0,
      "below threshold must not arm the breaker",
    );

    rotator.recordProvider429(rotator.accounts[2], "claude", cooldownMs, false);
    assert.ok(
      rotator.modelBreakers["claude"] > now,
      "3 unique accounts with plain 429 must arm the model breaker",
    );
  });

  it("preserves omitted provider credentials when replacing config", async () => {
    const config = makeConfig();
    config.accounts[0].credentials = [
      {
        provider: "google-antigravity",
        refreshToken: "google-refresh",
        projectId: "project-a",
      },
      { provider: "opencode-zen", apiKey: "zen-secret" },
    ];
    const rotator = new AccountRotator(config);
    rotator.stopQuotaPolling();

    await rotator.replaceConfig({
      ...config,
      accounts: [
        {
          email: "a@example.com",
          refreshToken: "google-refresh",
          projectId: "project-a",
        },
      ],
    });

    const account = rotator.getConfig().accounts.find(
      (entry) => entry.email === "a@example.com",
    );
    assert.equal(
      account?.credentials?.find((credential) => credential.provider === "opencode-zen")?.apiKey,
      "zen-secret",
    );
  });

  it("skips invalidated providers during quota polling and auto-warmup kickstart until re-authenticated", async () => {
    const config = makeConfig();
    config.accounts = [
      {
        email: "loop-guard@example.com",
        refreshToken: "google-refresh",
        projectId: "proj-loop",
        credentials: [
          {
            provider: "google-antigravity",
            refreshToken: "google-refresh",
            projectId: "proj-loop",
          },
          { provider: "ollama", apiKey: "ollama-bad-key" },
        ],
      },
    ];
    const rotator = new AccountRotator(config);
    rotator.stopQuotaPolling();
    const account = rotator["accounts"][0];
    account.accessToken = "valid-google-token";
    account.tokenExpires = Date.now() + 60 * 60_000;
    account.providerTokens = {
      "google-antigravity": { accessToken: "valid-google-token", tokenExpires: Date.now() + 60 * 60_000 },
    };
    account.quota = [
      {
        modelKey: "claude",
        displayName: "Claude",
        providerId: "google-antigravity",
        percentRemaining: 100,
        resetTime: null,
        timerType: "fresh",
      },
    ];

    const isOllamaUrl = (rawUrl: string): boolean => {
      try {
        const hostname = new URL(rawUrl).hostname;
        return hostname === "ollama.com" || hostname.endsWith(".ollama.com");
      } catch {
        return false;
      }
    };

    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (isOllamaUrl(url)) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (url.includes("generateContent") || url.includes("streamGenerateContent")) {
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              status: "PERMISSION_DENIED",
              message: "Verify your account to continue.",
              details: [{ reason: "VALIDATION_REQUIRED" }],
            },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ models: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      // First quota poll hits Ollama 401 -> marks ollama invalid
      await rotator.pollAccountQuota(account);
      assert.ok(account.invalidProviders?.ollama, "ollama should be marked invalid after 401");
      const ollamaCallsAfterFirstPoll = calls.filter(isOllamaUrl).length;
      assert.equal(ollamaCallsAfterFirstPoll, 1);

      // Second quota poll must NOT hit Ollama again
      await rotator.pollAccountQuota(account);
      assert.equal(
        calls.filter(isOllamaUrl).length,
        1,
        "invalidated ollama credential must not be re-polled every cycle",
      );

      // First kickstart hits Google 403 VALIDATION_REQUIRED -> marks google-antigravity invalid
      const ks1 = await rotator.kickstartAllFreshTimers(account.config.email);
      assert.equal(ks1.results.length, 1);
      assert.equal(ks1.results[0].status, 403);
      assert.ok(
        account.invalidProviders?.["google-antigravity"],
        "google-antigravity should be marked invalid after 403 enforcement",
      );

      // Second kickstartAllFreshTimers and direct kickstartTimerForAccount must skip without upstream calls
      const callsBeforeSecondKickstart = calls.length;
      const ks2 = await rotator.kickstartAllFreshTimers(account.config.email);
      assert.equal(ks2.results.length, 0, "invalidated provider pools must be skipped by kickstartAllFreshTimers");
      const ksDirect = await rotator.kickstartTimerForAccount(account.config.email, "claude", false);
      assert.equal(ksDirect.ok, false);
      assert.equal(ksDirect.status, 409);
      assert.equal(calls.length, callsBeforeSecondKickstart, "no upstream kickstart call when provider is invalid");

      // Re-authenticating via addOrUpdateAccount clears invalidProviders for the updated provider
      await rotator.addOrUpdateAccount({
        email: account.config.email,
        refreshToken: "new-google-refresh",
        projectId: "proj-loop",
        credentials: [{ provider: "ollama", apiKey: "ollama-new-key" }],
      });
      assert.equal(account.invalidProviders?.ollama, undefined);
      assert.equal(account.invalidProviders?.["google-antigravity"], undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("derives proDetected and wasProAccount from paid account tiers as well as legacy type", () => {
    const config = makeConfig();
    config.accounts = [
      { email: "pro-tier@example.com", refreshToken: "rt1", projectId: "p1", tier: "pro" },
      { email: "ultra-tier@example.com", refreshToken: "rt2", projectId: "p2", tier: "ultra" },
      { email: "plus-tier@example.com", refreshToken: "rt3", projectId: "p3", tier: "plus" },
      { email: "free-override@example.com", refreshToken: "rt4", projectId: "p4", type: "pro", tier: "free" },
      { email: "legacy-pro@example.com", refreshToken: "rt5", projectId: "p5", type: "pro" },
      { email: "unknown-tier@example.com", refreshToken: "rt6", projectId: "p6", tier: "unknown" },
    ];
    const rotator = new AccountRotator(config);
    try {
      const status = rotator.getStatus();
      const byEmail = new Map(status.accounts.map((a) => [a.email, a]));

      assert.equal(byEmail.get("pro-tier@example.com")?.proDetected, true);
      assert.equal(byEmail.get("ultra-tier@example.com")?.proDetected, true);
      assert.equal(byEmail.get("plus-tier@example.com")?.proDetected, true);
      assert.equal(byEmail.get("free-override@example.com")?.proDetected, false);
      assert.equal(byEmail.get("legacy-pro@example.com")?.proDetected, true);
      assert.equal(byEmail.get("unknown-tier@example.com")?.proDetected, false);

      const runtimes = (rotator as unknown as { accounts: Parameters<typeof rotator.getFlagContext>[0][] }).accounts;
      const proCtx = rotator.getFlagContext(runtimes[0], "gemini");
      const freeCtx = rotator.getFlagContext(runtimes[3], "gemini");
      const legacyCtx = rotator.getFlagContext(runtimes[4], "gemini");
      assert.equal(proCtx.wasProAccount, true);
      assert.equal(freeCtx.wasProAccount, false);
      assert.equal(legacyCtx.wasProAccount, true);
    } finally {
      rotator.stopQuotaPolling();
    }
  });

  it("resets consecutiveErrors and lastError when markExhausted records quota cooldown", () => {
    const config = makeConfig();
    config.accounts = [
      { email: "exhaust@example.com", refreshToken: "rt1", projectId: "p1", tier: "pro" },
    ];
    const rotator = new AccountRotator(config);
    try {
      const runtime = (rotator as unknown as { accounts: Parameters<typeof rotator.markError>[0][] }).accounts[0]!;
      rotator.markError(runtime, "transient 500");
      rotator.markError(runtime, "transient 500");
      assert.equal(runtime.consecutiveErrors, 2);
      assert.equal(rotator.getStatus().accounts[0]?.status, "error");

      rotator.markExhausted(runtime, "claude", 60_000, "RESOURCE_EXHAUSTED");
      assert.equal(runtime.consecutiveErrors, 0);
      assert.equal(runtime.lastError, null);
      assert.notEqual(rotator.getStatus().accounts[0]?.status, "error");
    } finally {
      rotator.stopQuotaPolling();
    }
  });

  it("queues and resolves to the replacement account when accountSwitchCooldownMs is short", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.accountSwitchCooldownMs = 120;
    config.accounts = [
      { email: "switch-short-1@agy.test", refreshToken: "r0", projectId: "p0", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r0" }] },
      { email: "switch-short-2@agy.test", refreshToken: "r1", projectId: "p1", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r1" }] },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.modelState.clear();
    rotator.lastProviderActivity.clear();
    rotator.defaultIndex = 0;
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    const model = "agy:gemini";
    for (const acc of rotator.accounts) {
      acc.cooldownsByModel = {};
      acc.quota = [
        { modelKey: model, displayName: "Gemini Models", providerId: "antigravity-agy", percentRemaining: 50, resetTime: null, timerType: "7d" },
      ];
    }

    try {
      const first = await rotator.getActiveAccount(model, undefined, "antigravity-agy");
      assert.equal(first?.config.email, "switch-short-1@agy.test");
      rotator.finishRequest(first, model, "antigravity-agy");

      rotator.markExhausted(rotator.accounts[0], model, 3 * 3600_000, "Individual quota reached", {
        providerId: "antigravity-agy",
        zeroQuotaDisplay: true,
      });

      const switched = await rotator.getActiveAccount(model, undefined, "antigravity-agy");
      assert.equal(switched?.config.email, "switch-short-2@agy.test");
      rotator.finishRequest(switched, model, "antigravity-agy");
    } finally {
      clearTimeout(rotator.stateSaveTimer);
      rotator.stateSaveTimer = null;
      rotator.clearRequestWaiterWake?.();
    }
  });

  it("resolves immediately to null when AbortSignal aborts while waiting on accountSwitchCooldownMs", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.accountSwitchCooldownMs = 60_000;
    config.accounts = [
      { email: "switch-abort-1@agy.test", refreshToken: "r0", projectId: "p0", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r0" }] },
      { email: "switch-abort-2@agy.test", refreshToken: "r1", projectId: "p1", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r1" }] },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.modelState.clear();
    rotator.lastProviderActivity.clear();
    rotator.defaultIndex = 0;
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    const model = "agy:gemini";
    for (const acc of rotator.accounts) {
      acc.cooldownsByModel = {};
      acc.quota = [
        { modelKey: model, displayName: "Gemini Models", providerId: "antigravity-agy", percentRemaining: 50, resetTime: null, timerType: "7d" },
      ];
    }

    try {
      const first = await rotator.getActiveAccount(model, undefined, "antigravity-agy");
      assert.equal(first?.config.email, "switch-abort-1@agy.test");
      rotator.finishRequest(first, model, "antigravity-agy");

      rotator.markExhausted(rotator.accounts[0], model, 3 * 3600_000, "Individual quota reached", {
        providerId: "antigravity-agy",
        zeroQuotaDisplay: true,
      });

      const controller = new AbortController();
      const pending = rotator.getActiveAccount(model, controller.signal, "antigravity-agy");
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(rotator.requestWaiters.length, 1);

      const abortStartedAt = Date.now();
      controller.abort();
      const aborted = await pending;
      assert.equal(aborted, null);
      assert.ok(Date.now() - abortStartedAt < 1000, "aborted waiter must resolve immediately");
      assert.equal(rotator.requestWaiters.length, 0);
    } finally {
      clearTimeout(rotator.stateSaveTimer);
      rotator.stateSaveTimer = null;
      rotator.clearRequestWaiterWake?.();
    }
  });

  it("returns null immediately when accountSwitchCooldownMs exceeds MAX_SWITCH_COOLDOWN_QUEUE_WAIT_MS", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.accountSwitchCooldownMs = 180_000;
    config.accounts = [
      { email: "switch-max-1@agy.test", refreshToken: "r0", projectId: "p0", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r0" }] },
      { email: "switch-max-2@agy.test", refreshToken: "r1", projectId: "p1", tier: "pro", provider: "antigravity-agy", credentials: [{ provider: "antigravity-agy", refreshToken: "r1" }] },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.modelState.clear();
    rotator.lastProviderActivity.clear();
    rotator.defaultIndex = 0;
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    const model = "agy:gemini";
    for (const acc of rotator.accounts) {
      acc.cooldownsByModel = {};
      acc.quota = [
        { modelKey: model, displayName: "Gemini Models", providerId: "antigravity-agy", percentRemaining: 50, resetTime: null, timerType: "7d" },
      ];
    }

    try {
      const first = await rotator.getActiveAccount(model, undefined, "antigravity-agy");
      assert.equal(first?.config.email, "switch-max-1@agy.test");
      rotator.finishRequest(first, model, "antigravity-agy");

      rotator.markExhausted(rotator.accounts[0], model, 3 * 3600_000, "Individual quota reached", {
        providerId: "antigravity-agy",
        zeroQuotaDisplay: true,
      });

      const startedAt = Date.now();
      const blocked = await rotator.getActiveAccount(model, undefined, "antigravity-agy");
      assert.equal(blocked, null);
      assert.ok(Date.now() - startedAt < 1000, "oversized switch cooldown must not wait in queue");
      assert.equal(rotator.requestWaiters.length, 0);
    } finally {
      clearTimeout(rotator.stateSaveTimer);
      rotator.stateSaveTimer = null;
      rotator.clearRequestWaiterWake?.();
    }
  });

  it("ignores expired cooldowns in health scores and prunes them on getStatus() and saveState()", async () => {
    const config = makeConfig();
    config.accounts = [
      {
        email: "cooldown-prune@example.com",
        refreshToken: "rt-cooldown",
        projectId: "proj-cooldown",
        tier: "pro",
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    try {
      const account = rotator.accounts[0];
      const now = Date.now();
      account.consecutiveErrors = 0;
      account.quota = [
        {
          modelKey: "gemini",
          displayName: "G3.1Pro",
          percentRemaining: 80,
          resetTime: null,
          timerType: "7d",
        },
      ];

      // Expired cooldowns must not apply cooldownPenalty in getHealthScoreBreakdown().
      account.cooldownsByModel = {
        "gemini-3.1-pro": now - 5_000,
        "claude-sonnet-4-5": Number.NaN,
      };
      account.providerCooldowns = {
        "google-antigravity": now - 1_000,
      };
      const expiredBreakdown = rotator.getHealthScoreBreakdown(account, now);
      assert.equal(expiredBreakdown.cooldownPenalty, 0);
      assert.equal(expiredBreakdown.score, 0.8);

      // getStatus() omits expired cooldown penalty in routingDiagnostics and prunes expired entries.
      const status = rotator.getStatus();
      assert.equal(status.accounts[0].cooldownsByModel["gemini-3.1-pro"], undefined);
      assert.equal(status.accounts[0].cooldownsByModel["claude-sonnet-4-5"], undefined);
      assert.equal(status.accounts[0].providerCooldowns, undefined);
      const diagAfterPrune = status.routingDiagnostics.gemini.accounts[0];
      assert.equal(diagAfterPrune.healthBreakdown.cooldownPenalty, 0);
      assert.equal(diagAfterPrune.healthScore, 0.8);

      // saveState() prunes expired cooldowns before persisting.
      account.cooldownsByModel = {
        "gemini-3.1-pro": Date.now() - 10_000,
      };
      account.providerCooldowns = {
        "google-antigravity": Date.now() - 10_000,
      };
      await rotator.saveState();
      assert.deepEqual(account.cooldownsByModel, {});
      assert.equal(account.providerCooldowns, undefined);

      // Active future cooldowns still apply cooldownPenalty: 0.1 and are preserved.
      const futureDeadline = Date.now() + 60_000;
      account.cooldownsByModel = { "gemini-3.1-pro": futureDeadline };
      const activeBreakdown = rotator.getHealthScoreBreakdown(account, Date.now());
      assert.equal(activeBreakdown.cooldownPenalty, 0.1);
      assert.equal(activeBreakdown.score, 0.7);
      const activeStatus = rotator.getStatus();
      assert.equal(
        activeStatus.routingDiagnostics.gemini.accounts[0].healthBreakdown.cooldownPenalty,
        0.1,
      );
      assert.equal(account.cooldownsByModel["gemini-3.1-pro"], futureDeadline);
    } finally {
      clearTimeout(rotator.stateSaveTimer);
      rotator.stateSaveTimer = null;
    }
  });

  it("prunes stale legacy google-antigravity modelState entries when no account can serve them", () => {
    // Case A: all accounts are antigravity-agy-only
    const agyConfig = makeConfig();
    agyConfig.accounts = [
      {
        email: "agy-only-1@agy.test",
        refreshToken: "r0",
        projectId: "p0",
        tier: "pro",
        provider: "antigravity-agy",
        credentials: [{ provider: "antigravity-agy", refreshToken: "r0" }],
      },
    ];
    const agyRotator = new AccountRotator(agyConfig) as any;
    agyRotator.stopQuotaPolling();
    try {
      agyRotator.accounts[0].quota = [
        {
          modelKey: "agy:gemini",
          displayName: "AGY Gemini",
          providerId: "antigravity-agy",
          percentRemaining: 90,
          resetTime: null,
          timerType: "5h",
        },
        {
          modelKey: "gemini",
          displayName: "G3.1Pro",
          providerId: "google-antigravity",
          percentRemaining: 50,
          resetTime: null,
          timerType: "7d",
        },
      ];
      for (const staleKey of ["gemini-2.5-flash", "gemini-4-hydrogen-high", "__default__"]) {
        agyRotator.modelState.set(staleKey, {
          activeAccountIndex: 0,
          quotaAtRotationStart: -1,
          requestsOnActiveAccount: 0,
        });
      }
      agyRotator.modelState.set("agy:gemini", {
        activeAccountIndex: 0,
        quotaAtRotationStart: 90,
        requestsOnActiveAccount: 0,
      });

      const status = agyRotator.getStatus();
      for (const staleKey of ["gemini-2.5-flash", "gemini-4-hydrogen-high", "__default__"]) {
        assert.equal(agyRotator.modelState.has(staleKey), false, `${staleKey} must be pruned from modelState`);
        assert.equal(status.routingDiagnostics[staleKey], undefined, `${staleKey} must be omitted from routingDiagnostics`);
      }
      assert.equal(status.routingDiagnostics.gemini, undefined, "unowned google-antigravity quota row must be omitted");
      assert.ok(status.routingDiagnostics["agy:gemini"], "active agy:gemini pool must remain");
    } finally {
      clearTimeout(agyRotator.stateSaveTimer);
      agyRotator.stateSaveTimer = null;
    }

    // Case B: accounts have google-antigravity turned off without quota rows
    const disabledGoogleConfig = makeConfig();
    disabledGoogleConfig.disabledProviders = ["google-antigravity"];
    const disabledRotator = new AccountRotator(disabledGoogleConfig) as any;
    disabledRotator.stopQuotaPolling();
    try {
      for (const account of disabledRotator.accounts) {
        account.quota = [];
      }
      for (const staleKey of ["gemini-2.5-flash", "gemini-4-hydrogen-high", "__default__"]) {
        disabledRotator.modelState.set(staleKey, {
          activeAccountIndex: 0,
          quotaAtRotationStart: -1,
          requestsOnActiveAccount: 0,
        });
      }

      const status = disabledRotator.getStatus();
      for (const staleKey of ["gemini-2.5-flash", "gemini-4-hydrogen-high", "__default__"]) {
        assert.equal(disabledRotator.modelState.has(staleKey), false, `${staleKey} must be pruned when google-antigravity is off`);
        assert.equal(status.routingDiagnostics[staleKey], undefined, `${staleKey} must be omitted when google-antigravity is off`);
      }
    } finally {
      clearTimeout(disabledRotator.stateSaveTimer);
      disabledRotator.stateSaveTimer = null;
    }
  });

  it("keeps getActiveAgyPollTargets read-only and selects soonest weekly reset in routingDiagnostics for independent AGY pools", async () => {
    const config = makeConfig();
    config.routingPolicy = "sticky-quota";
    config.accounts = [
      {
        email: "agy-refine-1@agy.test",
        refreshToken: "r0",
        projectId: "p0",
        tier: "pro",
        provider: "antigravity-agy",
        credentials: [{ provider: "antigravity-agy", refreshToken: "r0" }],
      },
      {
        email: "agy-refine-2@agy.test",
        refreshToken: "r1",
        projectId: "p1",
        tier: "pro",
        provider: "antigravity-agy",
        credentials: [{ provider: "antigravity-agy", refreshToken: "r1" }],
      },
    ];
    const rotator = new AccountRotator(config) as any;
    rotator.stopQuotaPolling();
    rotator.modelState.clear();
    rotator.lastProviderActivity.clear();
    rotator.defaultIndex = 0;
    rotator.ensureValidToken = async () => {};
    rotator.ensureValidTokenForModel = async () => {};
    try {
      const now = Date.now();
      rotator.accounts[0].cooldownsByModel = {};
      rotator.accounts[0].quota = [
        { modelKey: "agy:gemini", displayName: "AGY Gemini", providerId: "antigravity-agy", percentRemaining: 80, resetTime: null, timerType: "5h" },
        { modelKey: "agy:claude", displayName: "AGY Claude", providerId: "antigravity-agy", percentRemaining: 80, resetTime: new Date(now + 48 * 3600_000).toISOString(), timerType: "7d", windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 80, resetTime: new Date(now + 48 * 3600_000).toISOString(), durationMs: 7 * 24 * 3600_000, active: true }] },
      ];
      rotator.accounts[1].cooldownsByModel = {};
      rotator.accounts[1].quota = [
        { modelKey: "agy:gemini", displayName: "AGY Gemini", providerId: "antigravity-agy", percentRemaining: 80, resetTime: null, timerType: "5h" },
        { modelKey: "agy:claude", displayName: "AGY Claude", providerId: "antigravity-agy", percentRemaining: 60, resetTime: new Date(now + 4 * 3600_000).toISOString(), timerType: "7d", windows: [{ id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 60, resetTime: new Date(now + 4 * 3600_000).toISOString(), durationMs: 7 * 24 * 3600_000, active: true }] },
      ];

      rotator.modelState.set("agy:gemini", {
        activeAccountIndex: 0,
        stickyAccountIndex: 0,
        quotaAtRotationStart: 80,
        requestsOnActiveAccount: 0,
      });
      rotator.modelState.set("agy:claude", {
        activeAccountIndex: 0,
        stickyAccountIndex: 0,
        quotaAtRotationStart: 80,
        requestsOnActiveAccount: 0,
      });

      // getActiveAgyPollTargets must not mutate modelState.
      const stateBeforePoll = new Map(
        Array.from(rotator.modelState.entries(), ([k, v]: [string, any]) => [k, { ...v }]),
      );
      rotator.getActiveAgyPollTargets();
      assert.deepEqual(
        Array.from(rotator.modelState.entries()),
        Array.from(stateBeforePoll.entries()),
      );

      // Rotating agy:gemini leaves agy:claude independent.
      rotator.accounts[0].quota[0].percentRemaining = 0;
      const switched = await rotator.getActiveAccount("agy:gemini", undefined, "antigravity-agy");
      assert.equal(switched?.config.email, "agy-refine-2@agy.test");
      assert.equal(rotator.modelState.get("agy:claude")?.activeAccountIndex, 0);
      rotator.finishRequest(switched, "agy:gemini", "antigravity-agy");

      // routingDiagnostics["agy:claude"].selectedEmail matches soonest weekly reset (agy-refine-2, 4h vs 48h).
      const status = rotator.getStatus();
      assert.equal(status.routingDiagnostics["agy:claude"]?.selectedEmail, "agy-refine-2@agy.test");
    } finally {
      clearTimeout(rotator.stateSaveTimer);
      rotator.stateSaveTimer = null;
      rotator.clearRequestWaiterWake?.();
    }
  });
});
