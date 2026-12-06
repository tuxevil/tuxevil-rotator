import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveCliLogin, handleCliLoginApi } from "../src/onboarding.js";
import { removeAccountFromConfig } from "../src/account-store.js";
import { AgyAccountVault } from "../src/providers/antigravity-agy/vault.js";
import { ANTIGRAVITY_CODE_REDIRECT_URI } from "../src/providers/antigravity-agy/acp-login.js";
import type { AgyLoginStore } from "../src/providers/antigravity-agy/keychain.js";
import type { AccountConfig } from "../src/types.js";

function mockRes() {
  const state = { body: "", statusCode: 200, headers: {} as Record<string, string> };
  const res = {
    writeHead(code: number, headers?: Record<string, string>) {
      state.statusCode = code;
      if (headers) state.headers = headers;
    },
    end(chunk?: string) {
      if (chunk) state.body += chunk;
    },
  };
  return { res: res as never, state };
}

function mockReq(body: unknown) {
  const json = JSON.stringify(body);
  const readable = new Readable({
    read() {
      this.push(json);
      this.push(null);
    },
  }) as Readable & { headers: Record<string, string> };
  readable.headers = {};
  return readable as never;
}

describe("CLI login Antigravity AGY and action=start flows", () => {
  const memoryLoginStore: AgyLoginStore = {
    async read() { return null; },
    async write() {},
    async delete() {},
    async writeCredential() {},
    async syncFallback() {},
  };

  const createdEmails: string[] = [];
  const originalOAuthEnv = {
    clientId: process.env.ANTIGRAVITY_CLIENT_ID,
    clientSecret: process.env.ANTIGRAVITY_CLIENT_SECRET,
    redirectUri: process.env.ANTIGRAVITY_REDIRECT_URI,
  };

  before(async () => {
    process.env.ANTIGRAVITY_CLIENT_ID = "test-client-id";
    process.env.ANTIGRAVITY_CLIENT_SECRET = "test-client-secret";
    process.env.ANTIGRAVITY_REDIRECT_URI = "https://example.test/callback";
    if (!process.env.TUXEVIL_ROTATOR_DIR) {
      process.env.TUXEVIL_ROTATOR_DIR = mkdtempSync(join(tmpdir(), "tuxevil-onboarding-agy-"));
    }
    const { initDb } = await import("../src/db-store.js");
    await initDb();
  });

  after(async () => {
    if (originalOAuthEnv.clientId === undefined) delete process.env.ANTIGRAVITY_CLIENT_ID;
    else process.env.ANTIGRAVITY_CLIENT_ID = originalOAuthEnv.clientId;
    if (originalOAuthEnv.clientSecret === undefined) delete process.env.ANTIGRAVITY_CLIENT_SECRET;
    else process.env.ANTIGRAVITY_CLIENT_SECRET = originalOAuthEnv.clientSecret;
    if (originalOAuthEnv.redirectUri === undefined) delete process.env.ANTIGRAVITY_REDIRECT_URI;
    else process.env.ANTIGRAVITY_REDIRECT_URI = originalOAuthEnv.redirectUri;
    for (const addr of createdEmails) {
      await removeAccountFromConfig(addr).catch(() => undefined);
    }
  });

  it("preselects the Antigravity AGY tab when requested via initialProvider", () => {
    const { res, state } = mockRes();
    serveCliLogin(res, undefined, "antigravity-agy");
    assert.equal(state.statusCode, 200);
    assert.match(state.body, /<button class="tab active" data-panel="panel-agy">Antigravity AGY<\/button>/);
    assert.match(state.body, /<div class="panel active" id="panel-agy">/);
  });

  it("returns fresh authUrl and session on action=start for google-antigravity and openai-codex", async () => {
    for (const provider of ["google-antigravity", "openai-codex"] as const) {
      const req = mockReq({ provider, action: "start" });
      const { res, state } = mockRes();
      await handleCliLoginApi(req, res, { async addOrUpdateAccount() {} });
      assert.equal(state.statusCode, 200, state.body);
      const parsed = JSON.parse(state.body) as {
        ok: boolean;
        provider: string;
        session: string;
        authUrl: string;
      };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.provider, provider);
      assert.ok(parsed.session.length > 0);
      assert.match(parsed.authUrl, /^https:\/\//);
    }
  });

  it("imports cc-switch JSON into Antigravity AGY and associates AccountConfig with antigravity-agy", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "agy-vault-json-"));
    const vault = new AgyAccountVault({
      dataDir: vaultDir,
      loginStore: memoryLoginStore,
      desktopUserDataDir: null,
    });
    const uniqueEmail = `agy-json-${Date.now()}@example.com`;
    createdEmails.push(uniqueEmail);

    const recorder: AccountConfig[] = [];
    const rotator = {
      async addOrUpdateAccount(entry: AccountConfig) {
        recorder.push(entry);
      },
    };

    const req = mockReq({
      provider: "antigravity-agy",
      action: "import-json",
      accountsJson: JSON.stringify({
        accounts: {
          "sub-json-1": {
            sub: "sub-json-1",
            email: uniqueEmail,
            name: "AGY JSON User",
            credential: { token: { refresh_token: "1//test-refresh-token" } },
          },
        },
      }),
    });
    const { res, state } = mockRes();
    await handleCliLoginApi(req, res, rotator, { agyVault: vault });
    assert.equal(state.statusCode, 200, state.body);
    const parsed = JSON.parse(state.body) as {
      ok: boolean;
      provider: string;
      importedCount: number;
      emails: string[];
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.provider, "antigravity-agy");
    assert.equal(parsed.importedCount, 1);
    assert.deepEqual(parsed.emails, [uniqueEmail]);
    assert.equal(recorder.length, 1);
    assert.equal(recorder[0].provider, "antigravity-agy");
    assert.equal(recorder[0].credentials?.[0]?.provider, "antigravity-agy");
    assert.equal(recorder[0].credentials?.[0]?.providerAccountId, "sub-json-1");
  });

  it("starts and completes a headless antigravity-agy session and validates state", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "agy-vault-acp-"));
    const vault = new AgyAccountVault({
      dataDir: vaultDir,
      loginStore: memoryLoginStore,
      desktopUserDataDir: null,
    });
    const uniqueEmail = `agy-acp-${Date.now()}@example.com`;
    createdEmails.push(uniqueEmail);

    let completedRaw = "";
    let aborted = false;
    const recorder: AccountConfig[] = [];
    const rotator = {
      async addOrUpdateAccount(entry: AccountConfig) {
        recorder.push(entry);
      },
    };

    const expectedState = "agy-state-xyz";
    const startReq = mockReq({ provider: "antigravity-agy", action: "start" });
    const { res: startRes, state: startState } = mockRes();
    await handleCliLoginApi(startReq, startRes, rotator, {
      agyVault: vault,
      startAgySession: async () => ({
        authorizationUrl: `https://accounts.google.com/o/oauth2/auth?state=${expectedState}`,
        parsedUrl: {
          authorizationUrl: `https://accounts.google.com/o/oauth2/auth?state=${expectedState}`,
          redirectUri: ANTIGRAVITY_CODE_REDIRECT_URI,
          state: expectedState,
        },
        async complete(rawResponse, targetVault) {
          completedRaw = rawResponse;
          const payload = Buffer.from(
            JSON.stringify({ sub: "sub-acp-1", email: uniqueEmail }),
          ).toString("base64url");
          return targetVault.absorbCredential({
            token: { refresh_token: "1//acp-rt" },
            id_token: `hdr.${payload}.sig`,
          });
        },
        async abort() {
          aborted = true;
        },
      }),
    });
    assert.equal(startState.statusCode, 200, startState.body);
    const startPayload = JSON.parse(startState.body) as {
      ok: boolean;
      session: string;
      authUrl: string;
    };
    assert.equal(startPayload.ok, true);
    assert.match(startPayload.authUrl, /accounts\.google\.com/);

    // Wrong state must return 400 without consuming the session.
    const badReq = mockReq({
      provider: "antigravity-agy",
      action: "complete",
      session: startPayload.session,
      redirectUrl: `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=wrong&code=abc`,
    });
    const { res: badRes, state: badState } = mockRes();
    await handleCliLoginApi(badReq, badRes, rotator, { agyVault: vault });
    assert.equal(badState.statusCode, 400);

    const okReq = mockReq({
      provider: "antigravity-agy",
      action: "complete",
      session: startPayload.session,
      redirectUrl: `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=${expectedState}&code=real-code`,
    });
    const { res: okRes, state: okState } = mockRes();
    await handleCliLoginApi(okReq, okRes, rotator, { agyVault: vault });
    assert.equal(okState.statusCode, 200, okState.body);
    const okPayload = JSON.parse(okState.body) as {
      ok: boolean;
      provider: string;
      email: string;
    };
    assert.equal(okPayload.ok, true);
    assert.equal(okPayload.provider, "antigravity-agy");
    assert.equal(okPayload.email, uniqueEmail);
    assert.match(completedRaw, /code=real-code/);
    assert.equal(aborted, false);
    assert.equal(recorder.length, 1);
    assert.equal(recorder[0].provider, "antigravity-agy");
  });
});
