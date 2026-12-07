import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveCliLogin, handleCliLoginApi } from "../src/onboarding.js";
import { removeAccountFromConfig } from "../src/account-store.js";
import { AgyAccountVault } from "../src/providers/antigravity-agy/vault.js";
import {
  ANTIGRAVITY_CODE_REDIRECT_URI,
  applyBrowserSuppression,
  startAgyAcpSession,
  supportsAcpLogin,
} from "../src/providers/antigravity-agy/acp-login.js";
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

  it("suppresses host browser spawning and probes acp --help support", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-shim-"));
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    applyBrowserSuppression(env, "/usr/bin/agy", dir);
    if (process.platform !== "win32") {
      const opener = process.platform === "darwin" ? "open" : "xdg-open";
      const shimDir = join(dir, "agy-no-browser");
      assert.ok(existsSync(join(shimDir, opener)), "browser suppression shim script should exist");
      assert.ok(env.PATH?.startsWith(`${shimDir}:`), "PATH should prioritize shim directory");
    }

    const fakeAgy = join(dir, "fake-agy");
    writeFileSync(
      fakeAgy,
      "#!/bin/sh\nif [ \"$1\" = \"acp\" ] && [ \"$2\" = \"--help\" ]; then echo 'Usage: agy acp --login'; exit 0; fi\nexit 1\n",
      "utf8",
    );
    chmodSync(fakeAgy, 0o755);
    assert.equal(await supportsAcpLogin(fakeAgy), true);

    const oldAgy = join(dir, "old-agy");
    writeFileSync(oldAgy, "#!/bin/sh\necho 'no acp flag'\nexit 0\n", "utf8");
    chmodSync(oldAgy, 0o755);
    assert.equal(await supportsAcpLogin(oldAgy), false);
  });

  it("reports uncollected OS keychain login on status and imports it on import-current", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "agy-vault-kc-"));
    const email = `agy-kc-${Date.now()}@example.com`;
    createdEmails.push(email);
    const payload = Buffer.from(JSON.stringify({ sub: "sub-kc-1", email })).toString("base64url");
    const liveCred = JSON.stringify({
      token: { refresh_token: "1//kc-rt", access_token: "ya29.kc" },
      id_token: `hdr.${payload}.sig`,
    });
    const loginStore: AgyLoginStore = {
      async read() { return liveCred; },
      async write() {},
      async delete() {},
      async writeCredential() {},
      async syncFallback() {},
    };
    const vault = new AgyAccountVault({
      dataDir: vaultDir,
      loginStore,
      desktopUserDataDir: null,
    });
    const recorder: AccountConfig[] = [];
    const rotator = {
      async addOrUpdateAccount(entry: AccountConfig) {
        recorder.push(entry);
      },
    };

    const statusReq = mockReq({ provider: "antigravity-agy", action: "status" });
    const { res: stRes, state: stState } = mockRes();
    await handleCliLoginApi(statusReq, stRes, rotator, { agyVault: vault });
    assert.equal(stState.statusCode, 200, stState.body);
    const stPayload = JSON.parse(stState.body) as {
      ok: boolean;
      uncollectedLogin: { id: string; email?: string; label: string } | null;
    };
    assert.equal(stPayload.ok, true);
    assert.equal(stPayload.uncollectedLogin?.email, email);
    assert.equal((await vault.listAccounts()).length, 0, "status must never auto-import unseen logins");

    const impReq = mockReq({ provider: "antigravity-agy", action: "import-current" });
    const { res: impRes, state: impState } = mockRes();
    await handleCliLoginApi(impReq, impRes, rotator, { agyVault: vault });
    assert.equal(impState.statusCode, 200, impState.body);
    const impPayload = JSON.parse(impState.body) as { ok: boolean; email: string; provider: string };
    assert.equal(impPayload.ok, true);
    assert.equal(impPayload.provider, "antigravity-agy");
    assert.equal(impPayload.email, email);
    assert.equal(recorder.length, 1);
    assert.equal(recorder[0].provider, "antigravity-agy");
    assert.equal((await vault.listAccounts()).length, 1);
  });

  it("reads antigravity-oauth-token from tempHome/.gemini/antigravity-cli during startAgyAcpSession", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-acp-token-path-"));
    const vaultDir = mkdtempSync(join(tmpdir(), "agy-vault-real-path-"));
    const email = `agy-cli-file-${Date.now()}@example.com`;
    const fakeAgy = join(dir, "fake-agy-cli");
    writeFileSync(
      fakeAgy,
      [
        "#!/bin/sh",
        'if [ "$1" = "acp" ] && [ "$2" = "--login" ]; then',
        '  echo "Open this link in a browser to log in with Google:"',
        `  echo "  https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=state-cli-123&response_type=code"`,
        "  IFS= read -r code_line || exit 2",
        '  if [ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" != "1" ]; then exit 3; fi',
        '  mkdir -p "$HOME/.gemini/antigravity-cli"',
        `  printf '{"token":{"access_token":"ya29.cli","token_type":"Bearer","refresh_token":"1//cli-rt"},"auth_method":"oauth-personal","id_token_email":"${email}"}' > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`,
        `  echo "Logged in as ${email}."`,
        "  exit 0",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(fakeAgy, 0o755);

    const vault = new AgyAccountVault({
      dataDir: vaultDir,
      loginStore: memoryLoginStore,
      desktopUserDataDir: null,
    });
    const session = await startAgyAcpSession({ agyBin: fakeAgy, timeoutMs: 5000 });
    assert.match(session.authorizationUrl, /state=state-cli-123/);

    const account = await session.complete(
      `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=state-cli-123&code=auth-code-cli`,
      vault,
    );
    assert.equal(account.email, email);
    assert.equal(account.credential.id_token_email, email);
    const list = await vault.listAccounts();
    assert.equal(list.length, 1);
    assert.equal(list[0].email, email);
  });

  it("normalizes bare oauth2 token JSON and extracts email from stdout when omitted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-acp-bare-token-"));
    const vaultDir = mkdtempSync(join(tmpdir(), "agy-vault-bare-"));
    const email = `agy-bare-${Date.now()}@example.com`;
    const fakeAgy = join(dir, "fake-agy-bare");
    writeFileSync(
      fakeAgy,
      [
        "#!/bin/sh",
        'if [ "$1" = "acp" ] && [ "$2" = "--login" ]; then',
        `  echo "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=bare-state&response_type=code"`,
        "  IFS= read -r _ || exit 2",
        '  mkdir -p "$HOME/.gemini/antigravity-cli"',
        '  printf \'{"access_token":"ya29.bare","refresh_token":"1//bare-rt","token_type":"Bearer"}\' > "$HOME/.gemini/antigravity-cli/jetski-cli-oauth-token"',
        `  echo "Logged in as ${email}."`,
        "  exit 0",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(fakeAgy, 0o755);

    const vault = new AgyAccountVault({
      dataDir: vaultDir,
      loginStore: memoryLoginStore,
      desktopUserDataDir: null,
    });
    const session = await startAgyAcpSession({ agyBin: fakeAgy, timeoutMs: 5000 });
    const account = await session.complete("bare-auth-code", vault);
    assert.equal(account.email, email);
    assert.equal((account.credential.token as { refresh_token?: string })?.refresh_token, "1//bare-rt");
  });

  it("verifies/installs AGY binaries on demand during account association and surfaces errors", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "agy-vault-ensure-"));
    const vault = new AgyAccountVault({
      dataDir: vaultDir,
      loginStore: memoryLoginStore,
      desktopUserDataDir: null,
    });
    const email = `agy-ensure-${Date.now()}@example.com`;
    createdEmails.push(email);

    let ensureCalls = 0;
    const reqOk = mockReq({
      provider: "antigravity-agy",
      action: "import-json",
      accountsJson: JSON.stringify({
        accounts: {
          "sub-ens-1": {
            sub: "sub-ens-1",
            email,
            credential: { token: { refresh_token: "1//ens-rt" } },
          },
        },
      }),
    });
    const { res: okRes, state: okState } = mockRes();
    await handleCliLoginApi(
      reqOk,
      okRes,
      { async addOrUpdateAccount() {} },
      {
        agyVault: vault,
        ensureAgyBinaries: async () => {
          ensureCalls++;
          return {
            installed: true,
            languageServerPath: "/tmp/language_server",
            agyPath: "/tmp/agy",
          };
        },
      },
    );
    assert.equal(okState.statusCode, 200, okState.body);
    assert.equal(ensureCalls, 1);

    const reqFail = mockReq({ provider: "antigravity-agy", action: "start" });
    const { res: failRes, state: failState } = mockRes();
    await handleCliLoginApi(
      reqFail,
      failRes,
      { async addOrUpdateAccount() {} },
      {
        agyVault: vault,
        ensureAgyBinaries: async () => {
          throw new Error("installer network unreachable");
        },
      },
    );
    assert.equal(failState.statusCode, 400);
    assert.match(failState.body, /installer network unreachable/);
  });

  it("does not reference server-side escapeHtml inside /login-cli browser script", () => {
    const { res, state } = mockRes();
    serveCliLogin(res, undefined, "antigravity-agy");
    assert.equal(state.statusCode, 200);
    const scriptMatch = state.body.match(/<script>([\s\S]*?)<\/script>/i);
    assert.ok(scriptMatch, "expected inline <script> in /login-cli page");
    assert.doesNotMatch(
      scriptMatch[1],
      /\bescapeHtml\s*\(/,
      "inline browser script must not call server-only escapeHtml()",
    );
  });

  it("aborts pending antigravity-agy session on action=cancel and rejects fast if agy exited before code submission", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "agy-vault-cancel-"));
    const vault = new AgyAccountVault({
      dataDir: vaultDir,
      loginStore: memoryLoginStore,
      desktopUserDataDir: null,
    });
    const rotator = { async addOrUpdateAccount() {} };

    let abortedCount = 0;
    const expectedState = "cancel-state-99";
    const authUrl =
      `https://accounts.google.com/o/oauth2/auth?redirect_uri=${encodeURIComponent(ANTIGRAVITY_CODE_REDIRECT_URI)}&state=${expectedState}`;

    const startReq = mockReq({ provider: "antigravity-agy", action: "start" });
    const { res: startRes, state: startState } = mockRes();
    await handleCliLoginApi(startReq, startRes, rotator, {
      agyVault: vault,
      ensureAgyBinaries: async () => ({
        installed: false,
        languageServerPath: "/tmp/language_server",
        agyPath: "/tmp/agy",
      }),
      startAgySession: async () => ({
        authorizationUrl: authUrl,
        parsedUrl: {
          authorizationUrl: authUrl,
          redirectUri: ANTIGRAVITY_CODE_REDIRECT_URI,
          state: expectedState,
        },
        async complete() {
          throw new Error("should not complete after cancel");
        },
        async abort() {
          abortedCount++;
        },
      }),
    });
    assert.equal(startState.statusCode, 200);
    const { session } = JSON.parse(startState.body) as { session: string };
    assert.ok(session);

    const cancelReq = mockReq({ provider: "antigravity-agy", action: "cancel", session });
    const { res: cancelRes, state: cancelState } = mockRes();
    await handleCliLoginApi(cancelReq, cancelRes, rotator, { agyVault: vault });
    assert.equal(cancelState.statusCode, 200);
    assert.equal(abortedCount, 1);

    // Subsequent complete must report expired/invalid session.
    const completeReq = mockReq({
      provider: "antigravity-agy",
      action: "complete",
      session,
      redirectUrl: `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=${expectedState}&code=abc`,
    });
    const { res: compRes, state: compState } = mockRes();
    await handleCliLoginApi(completeReq, compRes, rotator, { agyVault: vault });
    assert.equal(compState.statusCode, 400);

    // Fast-fail when agy acp --login exits before code submission (no EPIPE / 10m hang).
    const dir = mkdtempSync(join(tmpdir(), "agy-acp-early-exit-"));
    const fakeAgy = join(dir, "fake-agy-early-exit");
    writeFileSync(
      fakeAgy,
      [
        "#!/bin/sh",
        'if [ "$1" = "acp" ] && [ "$2" = "--login" ]; then',
        `  echo "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=early-exit-state&response_type=code"`,
        "  exit 1",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(fakeAgy, 0o755);

    const earlySession = await startAgyAcpSession({ agyBin: fakeAgy, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 80));
    const startedAt = Date.now();
    await assert.rejects(
      () => earlySession.complete("some-code", vault),
      /exited before receiving|failed with exit code/,
    );
    assert.ok(Date.now() - startedAt < 2000, "early exit must reject immediately without hanging");
  });
});
