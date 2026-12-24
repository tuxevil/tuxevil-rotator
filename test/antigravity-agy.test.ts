import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  ANTIGRAVITY_AGY_PROVIDER_ID,
  emailAccountId,
  identifyAgyCredential,
  isLoggedOutMetadata,
  parseIdTokenClaims,
} from "../src/providers/antigravity-agy/identity.js";
import {
  DESKTOP_CREDENTIAL_SCOPE_FILENAME,
  GO_KEYRING_PREFIX,
  clearDesktopUserScopeIn,
  decodeAgyCredential,
  encodeAgyCredential,
  readIsolatedTokenFile,
  syncFallbackTokenFile,
  writeIsolatedTokenFile,
  type AgyLoginStore,
} from "../src/providers/antigravity-agy/keychain.js";
import {
  UNRECOGNIZED_KEY,
  forgetStashedLogin,
  getStashedRaw,
  putStashedLogin,
} from "../src/providers/antigravity-agy/stash.js";
import { AgyAccountVault } from "../src/providers/antigravity-agy/vault.js";
import {
  parseAuthorizationUrl,
  validateLoginResponse,
} from "../src/providers/antigravity-agy/acp-login.js";
import {
  AgyLanguageServerManager,
  HTTP_PORT_PATTERN,
  LS_API_SERVER_URL,
  LS_CLOUD_CODE_ENDPOINT,
  PORT_PATTERN,
  buildBaseLsArgs,
  getAgyLanguageServerManager,
  spawnLanguageServerProcess,
  type ManagedLsHandle,
} from "../src/providers/antigravity-agy/ls-manager.js";
import {
  AgyRpcError,
  callServerStreamRpc,
  callUnaryRpc,
  encodeConnectEnvelope,
  getAgyInferenceTimeoutMs,
  isAgyAuthExpiredError,
} from "../src/providers/antigravity-agy/ls-client.js";
import {
  AGY_MAX_MESSAGES,
  AGY_MAX_THINKING_SIGNATURE_BYTES,
  buildGetModelResponseRequest,
  createDeferredGeminiSseResponseFromUnary,
  createGeminiSseResponseFromStream,
  createGeminiSseResponseFromUnary,
} from "../src/providers/antigravity-agy/translator.js";
import { withRotation } from "../src/proxy.js";
import {
  forwardUnaryWithPreheaderGrace,
  mapRpcErrorToResponse,
} from "../src/providers/antigravity-agy/forward.js";
import {
  parseAntigravityAiPolicyRequired,
  parseAntigravityLocationBlock,
  parseAntigravityValidationRequired,
} from "../src/providers/google-antigravity/account-sanction.js";
import {
  fetchAgyQuota,
  parseAgyUsageCliOutput,
  parseRetrieveUserQuotaSummary,
} from "../src/providers/antigravity-agy/quota.js";
import {
  AGY_QUOTA_POOL_CLAUDE,
  AGY_QUOTA_POOL_GEMINI,
  agyModelCatalog,
  extractModelsFromGetAvailableModelsResponse,
  extractModelsFromListAvailableResponse,
  isUnsupportedAgyChatModel,
  parseAgyCliModelsOutput,
} from "../src/providers/antigravity-agy/catalog.js";
import {
  DEFAULT_AGY_AUTO_INSTALL,
  antigravityAgyAdapter,
  ensureAgyBinaries,
  getAgyInstallScriptPath,
  isAgyAutoInstallEnabled,
} from "../src/providers/antigravity-agy/index.js";
import { createGoogleStreamAccumulator } from "../src/providers/google-antigravity/forward.js";
import { openAIToAntigravityBody } from "../src/providers/google-antigravity/translators.js";
import { cacheThoughtSignature } from "../src/compat/cache.js";
import { getProviderAdapter, isKnownProvider } from "../src/providers/registry.js";
import type { AccountRuntime } from "../src/types.js";
import { validateAccountConfig } from "../src/validators.js";
import { normalizeAccountConfig } from "../src/config-normalize.js";
import { resolveModelRoute, type ModelCatalogSource } from "../src/model-catalog.js";
import { AccountRotator, getAccountIdentity } from "../src/rotator.js";
import { serveRefreshQuotaApi } from "../src/dashboard.js";
import { classifyUpstreamResponse } from "../src/proxy.js";
import { getCachedState, initDb, setCachedState } from "../src/db-store.js";
import type { Config } from "../src/types.js";

function fakeIdToken(claims: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(claims), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `e30.${payload}.sig`;
}

class MemoryLoginStore implements AgyLoginStore {
  raw: string | null = null;
  fallbackSynced: Array<Record<string, unknown>> = [];
  failNextReadback = false;

  async read(): Promise<string | null> {
    if (this.failNextReadback) {
      this.failNextReadback = false;
      return null;
    }
    return this.raw;
  }

  async write(value: string): Promise<void> {
    this.raw = value;
  }

  async delete(): Promise<void> {
    this.raw = null;
  }

  async writeCredential(credential: Record<string, unknown>): Promise<void> {
    this.raw = encodeAgyCredential(credential, "darwin");
  }

  async syncFallback(credential: Record<string, unknown>): Promise<void> {
    this.fallbackSynced.push(credential);
  }
}

describe("antigravity-agy provider", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "agy-provider-test-"));
    agyModelCatalog.clearForTest();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe("identity & keychain", () => {
    it("decodes JWT id_token claims and identifies agy 1.5 email-only credentials", () => {
      const token = fakeIdToken({ sub: "sub-123", email: "Alice@Example.com", name: "Alice" });
      assert.deepEqual(parseIdTokenClaims(token), {
        sub: "sub-123",
        email: "Alice@Example.com",
        name: "Alice",
      });
      assert.equal(parseIdTokenClaims(fakeIdToken({ email: "no-sub@example.com" })), null);
      assert.equal(emailAccountId(" Alice@Example.COM "), "email:alice@example.com");

      assert.equal(isLoggedOutMetadata({ writer_id: "agy", auth_method: "consumer" }), true);
      assert.equal(isLoggedOutMetadata({ token: {} }), true);
      assert.equal(
        isLoggedOutMetadata({ token: { refresh_token: "rt-1" } }),
        false,
      );

      const store = {
        accounts: {
          "sub-1": {
            sub: "sub-1",
            email: "bob@example.com",
            credential: { token: { refresh_token: "rt-bob" } },
          },
        },
        dismissed: [] as string[],
        dismissed_emails: {} as Record<string, string>,
      };

      // Matches stored account by refresh_token even when agy 1.5 omits id_token
      assert.equal(
        identifyAgyCredential(store, {
          token: { refresh_token: "rt-bob" },
          id_token_email: "BOB@example.com",
        })?.sub,
        "sub-1",
      );

      // Falls back to email:<lowercase> for unknown agy 1.5 credentials
      assert.deepEqual(
        identifyAgyCredential(store, {
          token: { refresh_token: "rt-new" },
          id_token_email: "Carol@Example.com",
        }),
        { sub: "email:carol@example.com", email: "Carol@Example.com" },
      );
    });

    it("encodes and decodes go-keyring base64 and slims oversized Windows credentials", () => {
      const cred = {
        token: { access_token: "at", refresh_token: "rt" },
        auth_method: "consumer",
        id_token: fakeIdToken({ sub: "1", email: "a@example.com", pad: "x".repeat(3000) }),
      };

      const macEncoded = encodeAgyCredential(cred, "darwin");
      assert.ok(macEncoded.startsWith(GO_KEYRING_PREFIX));
      assert.deepEqual(decodeAgyCredential(macEncoded), cred);

      const winEncoded = encodeAgyCredential(cred, "win32");
      assert.ok(!winEncoded.startsWith(GO_KEYRING_PREFIX));
      assert.ok(Buffer.byteLength(winEncoded, "utf8") <= 2560);
      const slim = decodeAgyCredential(winEncoded);
      assert.equal(slim.id_token, undefined);
      assert.equal(slim.id_token_email, "a@example.com");
    });

    it("syncs fallback file only when it already exists, clears desktop scope, and writes isolated token", async () => {
      const fallbackPath = join(tmpDir, "jetski-standalone-oauth-token");
      await syncFallbackTokenFile(fallbackPath, { token: { refresh_token: "rt-1" } });
      assert.equal(existsSync(fallbackPath), false);

      await writeFile(fallbackPath, "{}", "utf8");
      await syncFallbackTokenFile(fallbackPath, { token: { refresh_token: "rt-2" } });
      const synced = JSON.parse(await readFile(fallbackPath, "utf8")) as { token: { refresh_token: string } };
      assert.equal(synced.token.refresh_token, "rt-2");

      const desktopDir = join(tmpDir, "desktop");
      await writeFile(join(tmpDir, DESKTOP_CREDENTIAL_SCOPE_FILENAME), "scope", "utf8");
      await clearDesktopUserScopeIn(tmpDir);
      assert.equal(existsSync(join(tmpDir, DESKTOP_CREDENTIAL_SCOPE_FILENAME)), false);
      await clearDesktopUserScopeIn(desktopDir); // ENOENT is a no-op

      const profileDir = join(tmpDir, "profile-1");
      await writeIsolatedTokenFile(profileDir, { token: { refresh_token: "rt-iso" } });
      const loaded = await readIsolatedTokenFile(profileDir);
      assert.deepEqual(loaded, { token: { refresh_token: "rt-iso" } });
    });
  });

  describe("stash & vault", () => {
    it("stashes logins fail-closed and reads legacy single-entry format", async () => {
      const stashPath = join(tmpDir, "agy-login-stash.json");
      await putStashedLogin(stashPath, "sub-1", "raw-1");
      assert.equal(await getStashedRaw(stashPath, "sub-1"), "raw-1");
      await forgetStashedLogin(stashPath, "sub-1");
      assert.equal(await getStashedRaw(stashPath, "sub-1"), null);

      await writeFile(stashPath, JSON.stringify({ raw: "legacy-raw", saved_at: 123 }), "utf8");
      assert.equal(await getStashedRaw(stashPath, UNRECOGNIZED_KEY), "legacy-raw");

      await writeFile(stashPath, "{corrupt json", "utf8");
      await assert.rejects(() => putStashedLogin(stashPath, "sub-2", "raw-2"), /cannot be parsed/);
    });

    it("imports keychain, imports cc-switch store, stashes unmanaged login, and switches safely", async () => {
      const store = new MemoryLoginStore();
      const desktopDir = join(tmpDir, "desktop");
      const vault = new AgyAccountVault({
        dataDir: tmpDir,
        loginStore: store,
        desktopUserDataDir: desktopDir,
      });

      const credA = {
        token: { access_token: "at-a", refresh_token: "rt-a" },
        id_token: fakeIdToken({ sub: "sub-a", email: "a@example.com", name: "User A" }),
      };
      store.raw = encodeAgyCredential(credA, "darwin");

      const importedA = await vault.importCurrent();
      assert.equal(importedA.sub, "sub-a");
      assert.equal(importedA.email, "a@example.com");

      // Import second account from cc-switch agy_accounts.json
      const ccSwitchPath = join(tmpDir, "cc-switch-agy.json");
      const credB = {
        token: { access_token: "at-b", refresh_token: "rt-b" },
        id_token_email: "b@example.com",
      };
      await writeFile(
        ccSwitchPath,
        JSON.stringify({
          version: 1,
          accounts: {
            "sub-b": {
              sub: "sub-b",
              email: "b@example.com",
              credential: credB,
              authenticated_at: 1700000000,
              requires_reauth: false,
            },
            bad: { sub: "bad", credential: {} },
          },
        }),
        "utf8",
      );

      const importedCc = await vault.importFromCcSwitch(ccSwitchPath);
      assert.equal(importedCc.imported.length, 1);
      assert.deepEqual(importedCc.skipped, ["bad"]);

      // Simulate an unmanaged login sitting in keychain before switch
      const unmanagedCred = {
        token: { refresh_token: "rt-unmanaged" },
        id_token_email: "unmanaged@example.com",
      };
      const unmanagedRaw = encodeAgyCredential(unmanagedCred, "darwin");
      store.raw = unmanagedRaw;

      await writeFile(join(desktopDir, DESKTOP_CREDENTIAL_SCOPE_FILENAME), "cached-scope", "utf8").catch(
        async () => {
          const { mkdir } = await import("node:fs/promises");
          await mkdir(desktopDir, { recursive: true });
          await writeFile(join(desktopDir, DESKTOP_CREDENTIAL_SCOPE_FILENAME), "cached-scope", "utf8");
        },
      );

      const switched = await vault.switchKeychainTo("sub-b");
      assert.equal(switched.sub, "sub-b");
      assert.deepEqual(decodeAgyCredential(store.raw!), credB);
      assert.equal(store.fallbackSynced.length, 1);
      assert.equal(existsSync(join(desktopDir, DESKTOP_CREDENTIAL_SCOPE_FILENAME)), false);
      assert.equal(
        await getStashedRaw(vault.getStashPath(), "email:unmanaged@example.com"),
        unmanagedRaw,
      );

      const isolated = await vault.prepareIsolatedGeminiDir("sub-a");
      assert.equal(isolated.geminiDir, join(isolated.homeDir, ".gemini"));
      const isoRead = await readIsolatedTokenFile(isolated.geminiDir);
      assert.deepEqual(isoRead, credA);
    });

    it("stores vault and stash in DB-backed persistence without writing disk JSON files", async () => {
      const tmpDir = await mkdtemp(join(tmpdir(), "agy-db-mode-"));
      try {
        const dbRows: { vault: string | null; stash: string | null } = {
          vault: null,
          stash: null,
        };
        const store = new MemoryLoginStore();

        const vault = new AgyAccountVault({
          dataDir: tmpDir,
          loginStore: store,
          desktopUserDataDir: null,
          persistence: {
            readVaultSync: () => dbRows.vault,
            readVault: async () => dbRows.vault,
            writeVault: async (payload: string) => {
              dbRows.vault = payload;
            },
            stashTarget: {
              label: "rotator_settings:agy_login_stash",
              exists: () => dbRows.stash !== null,
              read: async () => dbRows.stash,
              write: async (payload: string) => {
                dbRows.stash = payload;
              },
            },
          },
        });

        const entry = await vault.absorbCredential({
          token: { access_token: "at-db", refresh_token: "rt-db" },
          id_token_email: "db-user@example.com",
        });
        assert.equal(entry.email, "db-user@example.com");
        assert.ok(dbRows.vault?.includes("rt-db"), "vault should persist into table row payload");
        assert.equal(existsSync(vault.getStorePath()), false, "disk agy-accounts.json must not be created when DB persistence is used");

        const listed = vault.listAccountsSync();
        assert.equal(listed.length, 1);
        assert.equal(listed[0].email, "db-user@example.com");

        // Stash an unrecognized keychain login via DB stash adapter
        store.raw = encodeAgyCredential(
          { token: { refresh_token: "rt-other" }, id_token_email: "other@example.com" },
          "linux",
        );
        await vault.switchKeychainTo(entry.sub);
        assert.ok(dbRows.stash?.includes("email:other@example.com"), "stash should persist into DB row");
        assert.equal(existsSync(vault.getStashPath()), false, "disk agy-login-stash.json must not be created when DB persistence is used");

        assert.equal(await vault.removeAccount("db-user@example.com"), true);
        assert.equal(vault.listAccountsSync().length, 0);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("acp login validation", () => {
    it("strictly validates authorization URLs and pasted codes/callbacks", () => {
      const validUrl =
        "https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=xyz123";
      const parsed = parseAuthorizationUrl(validUrl);
      assert.ok(parsed);
      assert.equal(parsed.state, "xyz123");

      assert.equal(parseAuthorizationUrl("https://evil.example/o/oauth2/auth?state=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code"), null);
      assert.equal(parseAuthorizationUrl("https://accounts.google.com/o/oauth2/auth?state=x&redirect_uri=http://localhost&response_type=code"), null);

      assert.equal(validateLoginResponse(parsed, "4/0AeanS0-code_123"), "4/0AeanS0-code_123");
      assert.equal(
        validateLoginResponse(
          parsed,
          "https://antigravity.google/oauth-callback?state=xyz123&code=my-auth-code",
        ),
        "https://antigravity.google/oauth-callback?state=xyz123&code=my-auth-code",
      );
      assert.equal(
        validateLoginResponse(
          parsed,
          "https://antigravity.google/oauth-callback?state=WRONG&code=my-auth-code",
        ),
        null,
      );
      assert.equal(validateLoginResponse(parsed, "bad code with spaces"), null);
    });
  });

  describe("language_server args & Connect-RPC client", () => {
    it("replaces lone surrogates so the LS proto JSON parser never sees \\udXXX escapes", () => {
      const frame = encodeConnectEnvelope({ text: `abc\ud83d...` });
      const json = frame.subarray(5).toString("utf8");
      assert.ok(!/\\ud[89a-f]/i.test(json), json);
      assert.equal(JSON.parse(json).text, "abc\ufffd...");
    });

    it("builds Antigravity.app-identical baseLsArgs and parses HTTP/HTTPS PORT_PATTERN", () => {
      const args = buildBaseLsArgs({
        ideVersion: "2.43.1",
        httpsServerPort: 0,
        httpServerPort: 0,
        appDataDir: "antigravity",
        geminiDir: "/tmp/agy-1",
      });
      assert.deepEqual(args, [
        "--standalone",
        "--override_ide_name",
        "antigravity",
        "--subclient_type",
        "hub",
        "--override_ide_version",
        "2.43.1",
        "--override_user_agent_name",
        "antigravity",
        "--https_server_port",
        "0",
        "--http_server_port",
        "0",
        "--app_data_dir",
        "antigravity",
        "--api_server_url",
        LS_API_SERVER_URL,
        "--cloud_code_endpoint",
        LS_CLOUD_CODE_ENDPOINT,
        "--gemini_dir",
        "/tmp/agy-1",
      ]);

      const argsWithoutHttp = buildBaseLsArgs({
        ideVersion: "2.39.0",
        httpsServerPort: 0,
        appDataDir: "antigravity",
      });
      assert.ok(!argsWithoutHttp.includes("--http_server_port"));

      const httpLine = "listening on random port at 54321 for HTTP";
      const httpsLine = "listening on loopback port at 54321 for HTTPS";
      assert.equal(HTTP_PORT_PATTERN.exec(httpLine)?.[1], "54321");
      assert.equal(HTTP_PORT_PATTERN.exec(httpsLine), null);

      const httpMatch = PORT_PATTERN.exec(httpLine);
      assert.equal(httpMatch?.[1], "54321");
      assert.equal(httpMatch?.[2], undefined);

      const httpsMatch = PORT_PATTERN.exec(httpsLine);
      assert.equal(httpsMatch?.[1], "54321");
      assert.equal(httpsMatch?.[2], "S");
    });

    it("selects http:// for 2.43.1+ HTTP listeners and https:// for legacy 2.39.0 HTTPS listeners", async () => {
      const dir = await mkdtemp(join(tmpdir(), "agy-ls-spawn-test-"));
      try {
        const scriptPath = join(dir, "mock-ls");
        const argsLogPath = join(dir, "args.json");
        await writeFile(
          scriptPath,
          [
            `#!${process.execPath}`,
            `const fs = require("node:fs");`,
            `fs.writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(process.argv.slice(2)));`,
            `const mode = process.env.MOCK_LS_MODE || "http";`,
            `if (mode === "https") {`,
            `  console.log("Language server listening on random port at 45124 for HTTPS (gRPC)");`,
            `} else {`,
            `  console.log("Language server listening on random port at 45123 for HTTP");`,
            `}`,
            `const keepAlive = setInterval(() => {}, 1000);`,
            `process.on("SIGTERM", () => { clearInterval(keepAlive); process.exit(0); });`,
          ].join("\n"),
          "utf8",
        );
        await chmod(scriptPath, 0o755);

        const prevMode = process.env.MOCK_LS_MODE;
        try {
          process.env.MOCK_LS_MODE = "http";
          const httpHandle = await spawnLanguageServerProcess({
            binaryPath: scriptPath,
            accountId: "acc-http",
            forceFileStorage: true,
            ideVersion: "2.43.1",
            startupTimeoutMs: 5_000,
          });
          try {
            assert.equal(httpHandle.port, 45123);
            assert.equal(httpHandle.baseUrl, "http://127.0.0.1:45123");
            const recordedArgs = JSON.parse(await readFile(argsLogPath, "utf8")) as string[];
            const httpsIdx = recordedArgs.indexOf("--https_server_port");
            assert.ok(httpsIdx >= 0);
            assert.equal(recordedArgs[httpsIdx + 1], "0");
            assert.equal(recordedArgs[httpsIdx + 2], "--http_server_port");
            assert.equal(recordedArgs[httpsIdx + 3], "0");
          } finally {
            await httpHandle.kill();
          }

          process.env.MOCK_LS_MODE = "https";
          const httpsHandle = await spawnLanguageServerProcess({
            binaryPath: scriptPath,
            accountId: "acc-https",
            forceFileStorage: true,
            ideVersion: "2.39.0",
            startupTimeoutMs: 5_000,
          });
          try {
            assert.equal(httpsHandle.port, 45124);
            assert.equal(httpsHandle.baseUrl, "https://127.0.0.1:45124");
          } finally {
            await httpsHandle.kill();
          }
        } finally {
          if (prevMode === undefined) delete process.env.MOCK_LS_MODE;
          else process.env.MOCK_LS_MODE = prevMode;
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("performs unary Connect-RPC and gzipped server-streaming envelopes over loopback", async () => {
      const { privateKey: _priv, publicKey: _pub } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
      });
      // Use loopback HTTP server to exercise framing, CSRF header, and error mapping
      const server = http.createServer((req, res) => {
        const csrf = req.headers["x-codeium-csrf-token"];
        if (csrf !== "test-csrf") {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "permission_denied", message: "bad csrf" }));
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.url?.endsWith("/GetAuthStatus")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ authResult: { hasValidAuth: true, projectId: "p-1" } }));
            return;
          }
          if (req.url?.endsWith("/RetrieveUserQuotaSummary")) {
            res.writeHead(429, { "content-type": "application/json" });
            res.end(JSON.stringify({ code: "resource_exhausted", message: "quota exceeded" }));
            return;
          }
          if (req.url?.endsWith("/StreamModelResponse")) {
            const reqBuf = Buffer.concat(chunks);
            assert.equal(reqBuf.readUInt8(0), 0x00);
            const reqJson = JSON.parse(reqBuf.subarray(5, 5 + reqBuf.readUInt32BE(1)).toString("utf8")) as {
              model: string;
            };
            assert.equal(reqJson.model, "MODEL_TEST");

            const frame1 = encodeConnectEnvelope({ deltaThinking: "hmm " });
            const gzPayload = gzipSync(Buffer.from(JSON.stringify({ deltaText: "hello", stopReason: "STOP_REASON_INCOMPLETE" }), "utf8"));
            const frame2 = Buffer.allocUnsafe(5 + gzPayload.length);
            frame2.writeUInt8(0x01, 0);
            frame2.writeUInt32BE(gzPayload.length, 1);
            gzPayload.copy(frame2, 5);

            const endPayload = Buffer.from("{}", "utf8");
            const endFrame = Buffer.allocUnsafe(5 + endPayload.length);
            endFrame.writeUInt8(0x02, 0);
            endFrame.writeUInt32BE(endPayload.length, 1);
            endPayload.copy(endFrame, 5);

            res.writeHead(200, { "content-type": "application/connect+json" });
            res.end(Buffer.concat([frame1, frame2, endFrame]));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as { port: number };
      const handle = { baseUrl: `http://127.0.0.1:${addr.port}`, csrfToken: "test-csrf" };

      try {
        const auth = await callUnaryRpc<unknown, { authResult: { hasValidAuth: boolean } }>(
          handle,
          "GetAuthStatus",
          {},
        );
        assert.equal(auth.authResult.hasValidAuth, true);

        await assert.rejects(
          () => callUnaryRpc(handle, "RetrieveUserQuotaSummary", {}),
          (err: unknown) => err instanceof AgyRpcError && err.httpStatus === 429,
        );

        const frames: Array<{ deltaThinking?: string; deltaText?: string }> = [];
        for await (const f of callServerStreamRpc<unknown, { deltaThinking?: string; deltaText?: string }>(
          handle,
          "StreamModelResponse",
          { model: "MODEL_TEST" },
        )) {
          frames.push(f);
        }
        assert.deepEqual(frames, [
          { deltaThinking: "hmm " },
          { deltaText: "hello", stopReason: "STOP_REASON_INCOMPLETE" },
        ]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe("translator, quota, catalog & routing", () => {
    it("routes tool-bearing requests to GetModelResponse and streams plain requests via StreamModelResponse", async () => {
      const plain = buildGetModelResponseRequest(
        {
          project: "",
          model: "gemini-4-hydrogen-high",
          request: {
            systemInstruction: { parts: [{ text: "Be concise" }] },
            contents: [{ role: "user", parts: [{ text: "Hi" }] }],
          },
        },
        "MODEL_GEMINI_4",
      );
      assert.equal(plain.canStream, true);
      assert.equal(plain.request.systemPrompt, "Be concise");
      assert.equal(plain.request.thinkingLevel, "GET_MODEL_RESPONSE_THINKING_LEVEL_HIGH");

      const withTools = buildGetModelResponseRequest(
        {
          project: "",
          model: "claude-sonnet-5-5-medium",
          request: {
            contents: [
              { role: "user", parts: [{ text: "Read foo" }] },
              {
                role: "model",
                parts: [{ functionCall: { id: "c1", name: "read_file", args: { path: "foo" } } }],
              },
              {
                role: "user",
                parts: [{ functionResponse: { id: "c1", name: "read_file", response: { ok: true } } }],
              },
            ],
            tools: [
              {
                functionDeclarations: [
                  { name: "read_file", description: "Reads file", parameters: { type: "object" } },
                ],
              },
            ],
            toolConfig: { functionCallingConfig: { mode: "AUTO" } },
          },
        },
        "MODEL_CLAUDE_5_5",
      );
      assert.equal(withTools.canStream, false);
      assert.equal(withTools.request.messages?.length, 3);
      assert.equal(withTools.request.messages?.[2]?.role, "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL");
      assert.equal(withTools.request.tools?.[0]?.name, "read_file");

      // Multi-turn OpenAI Gemini tool conversation goes through applyAntigravityTwinPayload,
      // which rewrites the trailing functionResponse turn to role="model". translator must
      // emit ROLE_TOOL (not an empty ROLE_MODEL turn that language_server rejects with 400).
      cacheThoughtSignature("call_ls_twin_1", "sig-xyz");
      const twinGeminiToolBody = openAIToAntigravityBody({
        model: "gemini-4-hydrogen-xhigh",
        messages: [
          { role: "user", content: "Check directory" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_ls_twin_1",
                type: "function",
                function: { name: "ls", arguments: '{"dir":"."}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_ls_twin_1", content: "README.md\nsrc/" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "ls",
              description: "List directory",
              parameters: { type: "object", properties: { dir: { type: "string" } } },
            },
          },
        ],
      });
      const builtFromTwin = buildGetModelResponseRequest(twinGeminiToolBody, "MODEL_GOOGLE_GEMINI_4_HYDROGEN_XHIGH");
      assert.equal(builtFromTwin.canStream, false);
      assert.deepEqual(
        builtFromTwin.request.messages?.map((m) => m.role),
        [
          "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER",
          "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL",
          "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL",
        ],
      );
      assert.equal(builtFromTwin.request.messages?.[1]?.toolCalls?.[0]?.name, "ls");
      assert.equal(builtFromTwin.request.messages?.[1]?.toolCalls?.[0]?.thinkingSignature, "sig-xyz");
      assert.equal(builtFromTwin.request.messages?.[2]?.toolCallId, "call_ls_twin_1");
      assert.equal(builtFromTwin.request.messages?.[2]?.text, "README.md\nsrc/");

      // A raw request ending on a pure model turn is guarded against InvalidArgument 400.
      const trailingModelBuilt = buildGetModelResponseRequest(
        {
          project: "",
          model: "gemini-4-hydrogen-high",
          request: {
            contents: [
              { role: "user", parts: [{ text: "Hi" }] },
              { role: "model", parts: [{ text: "Halfway reply" }] },
            ],
          },
        },
        "MODEL_GOOGLE_GEMINI_4_HYDROGEN_HIGH",
      );
      assert.deepEqual(
        trailingModelBuilt.request.messages?.map((m) => m.role),
        [
          "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER",
          "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL",
          "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER",
        ],
      );

      const sseRes = createGeminiSseResponseFromUnary(
        {
          thinking: "thought...",
          thinkingSignature: "sig-1",
          response: "Done!",
          toolCalls: [{ id: "c2", name: "ls", argumentsJson: '{"dir":"."}' }],
          stopReason: "STOP_REASON_FUNCTION_CALL",
          usage: { inputTokens: 12, outputTokens: 8, thinkingOutputTokens: 3, cacheReadTokens: 4 },
        },
        "claude-sonnet-5-5-medium",
      );
      const sseText = await sseRes.text();
      const acc = createGoogleStreamAccumulator();
      const usage = acc.append(sseText);
      acc.final();
      assert.equal(acc.getText(), "Done!");
      assert.deepEqual(usage, { inputTokens: 12, outputTokens: 8, cachedTokens: 4 });

      const streamRes = createGeminiSseResponseFromStream(
        (async function* () {
          yield { deltaThinking: "plan " };
          yield { deltaText: "hello ", stopReason: "STOP_REASON_UNSPECIFIED" };
          yield { deltaText: "world", stopReason: "STOP_REASON_INCOMPLETE" };
        })(),
        "gemini-4-hydrogen-high",
      );
      const streamText = await streamRes.text();
      const acc2 = createGoogleStreamAccumulator();
      acc2.append(streamText);
      acc2.final();
      assert.equal(acc2.getText(), "hello world");
    });

    it("parses RetrieveUserQuotaSummary and agy usage JSON into agy:gemini and agy:claude pools", () => {
      const summaryRows = parseRetrieveUserQuotaSummary(
        {
          response: {
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.8, resetTime: "2026-12-06T00:00:00Z" },
                  { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.9, resetTime: "2026-12-12T00:00:00Z" },
                ],
              },
              {
                displayName: "Claude and GPT models",
                buckets: [
                  { bucketId: "3p-5h", window: "5h", remainingFraction: 0.25, resetTime: "2026-12-06T00:00:00Z" },
                ],
              },
            ],
          },
        },
        Date.parse("2026-12-05T22:00:00Z"),
      );
      assert.equal(summaryRows.length, 2);
      const gem = summaryRows.find((r) => r.modelKey === AGY_QUOTA_POOL_GEMINI);
      const claude = summaryRows.find((r) => r.modelKey === AGY_QUOTA_POOL_CLAUDE);
      assert.equal(gem?.providerId, ANTIGRAVITY_AGY_PROVIDER_ID);
      assert.equal(gem?.percentRemaining, 80);
      assert.equal(gem?.windows?.length, 2);
      assert.equal(claude?.percentRemaining, 25);

      const cliUsage = parseAgyUsageCliOutput(
        JSON.stringify({
          status: "SUCCESS",
          command: {
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    { id: "gemini-5h", window: "5h", remaining_fraction: 0.5, reset_time: "2026-12-06T00:00:00Z" },
                  ],
                },
              ],
            },
          },
        }),
      );
      assert.equal(cliUsage.length, 1);
      assert.equal(cliUsage[0]?.modelKey, AGY_QUOTA_POOL_GEMINI);
      assert.equal(cliUsage[0]?.percentRemaining, 50);

      // Equal 100% windows: an active 7d weekly window paired with an inactive 5h window
      // must classify as 7d (not 5h).
      const activeWeeklyOnly = parseRetrieveUserQuotaSummary(
        {
          response: {
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 1, resetTime: "2026-12-16T11:19:18Z" },
                  { bucketId: "gemini-5h", window: "5h", remainingFraction: 1 },
                ],
              },
            ],
          },
        },
        Date.parse("2026-12-09T12:00:00Z"),
      );
      assert.equal(activeWeeklyOnly[0]?.timerType, "7d");
    });

    it("registers antigravity-agy adapter, parses agy models output, validates config, and routes discovered models", () => {
      assert.equal(isKnownProvider(ANTIGRAVITY_AGY_PROVIDER_ID), true);
      assert.equal(getProviderAdapter(ANTIGRAVITY_AGY_PROVIDER_ID), antigravityAgyAdapter);

      const parsed = parseAgyCliModelsOutput(
        "gemini-4-neon-high             Gemini 4 Neon (High)\nclaude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)\n",
      );
      assert.equal(parsed.length, 2);
      agyModelCatalog.updateModels(parsed);
      assert.equal(antigravityAgyAdapter.getPoolKey?.("claude-sonnet-5-5-medium"), AGY_QUOTA_POOL_CLAUDE);
      assert.equal(antigravityAgyAdapter.getPoolKey?.("gemini-4-neon-high"), AGY_QUOTA_POOL_GEMINI);

      const account = {
        email: "agy-user@example.com",
        provider: ANTIGRAVITY_AGY_PROVIDER_ID,
        credentials: [
          {
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            providerAccountId: "sub-agy-1",
            refreshToken: "rt-agy-1",
          },
        ],
      };
      assert.equal(validateAccountConfig(account).ok, true);

      const flatNormalized = normalizeAccountConfig({
        email: "flat@example.com",
        provider: ANTIGRAVITY_AGY_PROVIDER_ID,
        refreshToken: "rt-flat",
      });
      assert.equal(flatNormalized.credentials?.[0]?.provider, ANTIGRAVITY_AGY_PROVIDER_ID);

      const catalogSource: ModelCatalogSource = {
        getConfig: () => ({ accounts: [] } as unknown as Config),
        getAgyModels: () => ["gemini-4-neon-high", "claude-sonnet-5-5-medium"],
        hasActiveProvider: (id) => id === ANTIGRAVITY_AGY_PROVIDER_ID,
      };
      assert.deepEqual(resolveModelRoute(catalogSource, "gemini-4-neon-high"), {
        kind: "provider",
        providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
        modelId: "gemini-4-neon-high",
      });
    });

    it("extracts GetAvailableModels entries into agyModelCatalog with enum, contextWindow, supportsImages, and quota pools", () => {
      const entries = extractModelsFromGetAvailableModelsResponse({
        response: {
          models: {
            "gemini-4-neon-high": {
              displayName: "Gemini 4 Neon (High)",
              model: "MODEL_GOOGLE_GEMINI_4_NEON_HIGH",
              supportsImages: true,
              maxTokens: 1_048_576,
            },
            "claude-sonnet-5-5-medium": {
              displayName: "Claude Sonnet 5.5 (Medium)",
              model: 1024,
              supportsImages: true,
              maxTokens: 200_000,
            },
          },
        },
      });
      assert.equal(entries.length, 2);
      const gemini = entries.find((e) => e.id === "gemini-4-neon-high");
      const claude = entries.find((e) => e.id === "claude-sonnet-5-5-medium");
      assert.equal(gemini?.modelEnum, "MODEL_GOOGLE_GEMINI_4_NEON_HIGH");
      assert.equal(gemini?.displayName, "Gemini 4 Neon (High)");
      assert.equal(gemini?.contextWindow, 1_048_576);
      assert.equal(gemini?.supportsImages, true);
      assert.equal(gemini?.quotaPool, AGY_QUOTA_POOL_GEMINI);

      assert.equal(claude?.modelEnum, 1024);
      assert.equal(claude?.contextWindow, 200_000);
      assert.equal(claude?.quotaPool, AGY_QUOTA_POOL_CLAUDE);

      agyModelCatalog.updateModels(entries);
      assert.equal(agyModelCatalog.resolveModelEnum("gemini-4-neon-high"), "MODEL_GOOGLE_GEMINI_4_NEON_HIGH");
      assert.equal(agyModelCatalog.resolveModelEnum("claude-sonnet-5-5-medium"), 1024);
    });

    it("excludes unsupported image-generation models from GetAvailableModels while keeping multimodal chat models", () => {
      assert.equal(isUnsupportedAgyChatModel("gemini-nano-banana-3"), true);
      assert.equal(isUnsupportedAgyChatModel("imagen-3"), true);
      assert.equal(isUnsupportedAgyChatModel("custom-model", "Nano Banana 3"), true);
      assert.equal(isUnsupportedAgyChatModel("custom-model", "Acme Image Generation"), true);
      assert.equal(isUnsupportedAgyChatModel("gemini-4-neon-high", "Gemini 4 Neon (High)"), false);
      assert.equal(isUnsupportedAgyChatModel("claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"), false);

      const entries = extractModelsFromGetAvailableModelsResponse({
        response: {
          models: {
            "gemini-nano-banana-3": {
              displayName: "Nano Banana 3",
              model: "MODEL_GOOGLE_GEMINI_NANO_BANANA_3",
              supportsImages: true,
              maxTokens: 32_768,
            },
            "imagen-3": {
              displayName: "Imagen 3",
              model: "MODEL_GOOGLE_IMAGEN_3",
              supportsImages: false,
            },
            "custom-img-only": {
              displayName: "Studio Image Generation",
              model: "MODEL_STUDIO_IMG",
            },
            "gemini-4-neon-high": {
              displayName: "Gemini 4 Neon (High)",
              model: "MODEL_GOOGLE_GEMINI_4_NEON_HIGH",
              supportsImages: true,
              maxTokens: 1_048_576,
            },
            "claude-sonnet-5-5-high": {
              displayName: "Claude Sonnet 5.5 (High)",
              model: "MODEL_CLAUDE_5_5_SONNET_HIGH",
              supportsImages: true,
              maxTokens: 200_000,
            },
          },
        },
      });

      assert.deepEqual(
        entries.map((e) => e.id),
        ["gemini-4-neon-high", "claude-sonnet-5-5-high"],
      );
      assert.equal(entries[0]?.supportsImages, true);
      assert.equal(entries[1]?.supportsImages, true);
    });

    it("excludes gemini-nano-banana-3 across ListAvailableModels, agy CLI output, and persisted catalog hydration", () => {
      const listEntries = extractModelsFromListAvailableResponse({
        models: [
          {
            modelId: "gemini-nano-banana-3",
            model: "MODEL_GOOGLE_GEMINI_NANO_BANANA_3",
            displayName: "Nano Banana 3",
          },
          {
            modelId: "gemini-4-neon-high",
            model: "MODEL_GOOGLE_GEMINI_4_NEON_HIGH",
            displayName: "Gemini 4 Neon (High)",
          },
        ],
        modelTiers: {
          proModels: [
            {
              modelId: "claude-sonnet-5-5-high",
              model: "MODEL_CLAUDE_5_5_SONNET_HIGH",
              displayName: "Claude Sonnet 5.5 (High)",
            },
          ],
          flashModels: [
            {
              modelId: "imagen-3",
              model: "MODEL_GOOGLE_IMAGEN_3",
              displayName: "Imagen 3",
            },
          ],
        },
      });
      assert.deepEqual(
        listEntries.map((e) => e.id),
        ["gemini-4-neon-high", "claude-sonnet-5-5-high"],
      );

      const cliObjectEntries = parseAgyCliModelsOutput(
        JSON.stringify({
          models: [
            { id: "gemini-nano-banana-3", displayName: "Nano Banana 3" },
            { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" },
          ],
        }),
      );
      assert.deepEqual(
        cliObjectEntries.map((e) => e.id),
        ["gemini-4-neon-high"],
      );

      const cliStringEntries = parseAgyCliModelsOutput(
        JSON.stringify(["gemini-nano-banana-3", "claude-sonnet-5-5-high"]),
      );
      assert.deepEqual(
        cliStringEntries.map((e) => e.id),
        ["claude-sonnet-5-5-high"],
      );

      assert.deepEqual(
        parseAgyCliModelsOutput(JSON.stringify({ models: ["gemini-nano-banana-3"] })),
        [],
      );

      const cliTextEntries = parseAgyCliModelsOutput(
        "gemini-nano-banana-3           Nano Banana 3\ngemini-4-neon-high             Gemini 4 Neon (High)\n",
      );
      assert.deepEqual(
        cliTextEntries.map((e) => e.id),
        ["gemini-4-neon-high"],
      );

      // Simulate persisted state.agyModelCatalog hydration on restart
      agyModelCatalog.clearForTest();
      agyModelCatalog.updateModels([
        {
          id: "gemini-nano-banana-3",
          modelEnum: "MODEL_GOOGLE_GEMINI_NANO_BANANA_3",
          displayName: "Nano Banana 3",
          quotaPool: AGY_QUOTA_POOL_GEMINI,
          contextWindow: 32_768,
        },
        {
          id: "imagen-3",
          modelEnum: "MODEL_GOOGLE_IMAGEN_3",
          displayName: "Imagen 3",
          quotaPool: AGY_QUOTA_POOL_GEMINI,
          contextWindow: null,
        },
        {
          id: "gemini-4-neon-high",
          modelEnum: "MODEL_GOOGLE_GEMINI_4_NEON_HIGH",
          displayName: "Gemini 4 Neon (High)",
          quotaPool: AGY_QUOTA_POOL_GEMINI,
          contextWindow: 1_048_576,
          supportsImages: true,
        },
        {
          id: "claude-sonnet-5-5-high",
          modelEnum: "MODEL_CLAUDE_5_5_SONNET_HIGH",
          displayName: "Claude Sonnet 5.5 (High)",
          quotaPool: AGY_QUOTA_POOL_CLAUDE,
          contextWindow: 200_000,
          supportsImages: true,
        },
      ]);
      assert.equal(agyModelCatalog.hasModel("gemini-nano-banana-3"), false);
      assert.equal(agyModelCatalog.hasModel("imagen-3"), false);
      assert.deepEqual(agyModelCatalog.getModelIds(), [
        "gemini-4-neon-high",
        "claude-sonnet-5-5-high",
      ]);
      assert.equal(agyModelCatalog.getModel("gemini-4-neon-high")?.supportsImages, true);
      assert.equal(agyModelCatalog.getModel("claude-sonnet-5-5-high")?.supportsImages, true);
    });

    it("polls antigravity-agy only for the active serving account under sticky-quota and follows rotation", async () => {
      await initDb();
      const origFetchQuota = antigravityAgyAdapter.fetchQuota;
      const origEnsureValidToken = antigravityAgyAdapter.ensureValidToken;
      const polledEmails: string[] = [];
      antigravityAgyAdapter.ensureValidToken = async () => {};
      antigravityAgyAdapter.fetchQuota = async (account) => {
        polledEmails.push(account.config.email);
        account.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "Gemini Models",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: account.config.email === "a@agy.test" ? 80 : 100,
            resetTime: "2026-12-06T20:00:00Z",
            timerType: "5h",
          },
          {
            modelKey: AGY_QUOTA_POOL_CLAUDE,
            displayName: "Claude and GPT models",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 100,
            resetTime: null,
            timerType: "fresh",
          },
        ];
        account.lastPollByProvider ??= {};
        account.lastPollByProvider[ANTIGRAVITY_AGY_PROVIDER_ID] = "ok";
      };

      const makeAgyAccounts = () =>
        ["a@agy.test", "b@agy.test", "c@agy.test"].map((email) => ({
          email,
          provider: ANTIGRAVITY_AGY_PROVIDER_ID,
          tier: "pro" as const,
          credentials: [
            {
              provider: ANTIGRAVITY_AGY_PROVIDER_ID,
              providerAccountId: `sub-${email}`,
              refreshToken: `rt-${email}`,
            },
          ],
        }));

      let rotator: any;
      try {
        rotator = new AccountRotator({
          proxyPort: 51200,
          requestsPerRotation: 0,
          rotateOnQuotaDrop: 0,
          quotaPollIntervalMs: 300_000,
          routingPolicy: "sticky-quota",
          accounts: makeAgyAccounts(),
        } as unknown as Config);
        rotator.stopQuotaPolling();
        rotator.modelState.clear();

        // 1. Initial bulk poll picks only the active serving account (a@agy.test)
        await rotator.pollAllQuotas();
        assert.deepEqual(polledEmails, ["a@agy.test"]);

        // 2. When a@agy.test hits 0% and traffic rotates to b@agy.test, poll shifts to b@agy.test only
        polledEmails.length = 0;
        rotator.accounts[0].quota[0].percentRemaining = 0;
        rotator.accounts[0].quota[1].percentRemaining = 0;
        rotator.modelState.set(AGY_QUOTA_POOL_GEMINI, {
          activeAccountIndex: 1,
          stickyAccountIndex: 1,
          quotaAtRotationStart: 100,
          requestsOnActiveAccount: 0,
        });
        rotator.modelState.set(AGY_QUOTA_POOL_CLAUDE, {
          activeAccountIndex: 1,
          stickyAccountIndex: 1,
          quotaAtRotationStart: 100,
          requestsOnActiveAccount: 0,
        });

        await rotator.pollAllQuotas();
        assert.deepEqual(polledEmails, ["b@agy.test"]);

        // 3. Explicit single-account poll still works for an idle account
        polledEmails.length = 0;
        await rotator.pollAccountQuota(rotator.accounts[2]);
        assert.deepEqual(polledEmails, ["c@agy.test"]);

        // 4. Non-quota-aware policies (timer-first) still poll all eligible AGY accounts
        polledEmails.length = 0;
        rotator.config.routingPolicy = "timer-first";
        await rotator.pollAllQuotas();
        assert.deepEqual(polledEmails, ["a@agy.test", "b@agy.test", "c@agy.test"]);
      } finally {
        antigravityAgyAdapter.fetchQuota = origFetchQuota;
        antigravityAgyAdapter.ensureValidToken = origEnsureValidToken;
        if (rotator?.stateSaveTimer) {
          clearTimeout(rotator.stateSaveTimer);
          rotator.stateSaveTimer = null;
        }
      }
    });

    it("resolves cross-OS installer scripts and runs them on demand only when language_server or agy is missing", async () => {
      assert.equal(existsSync(getAgyInstallScriptPath("linux")), true);
      assert.equal(existsSync(getAgyInstallScriptPath("darwin")), true);
      assert.equal(existsSync(getAgyInstallScriptPath("win32")), true);

      // Fast-path when both binaries exist: installer must not run
      let scriptCalls = 0;
      const alreadyPresent = await ensureAgyBinaries({
        platform: "linux",
        checkLs: () => "/usr/local/bin/language_server",
        checkAgy: () => "/usr/local/bin/agy",
        runScript: async () => {
          scriptCalls++;
        },
      });
      assert.equal(alreadyPresent.installed, false);
      assert.equal(scriptCalls, 0);

      // Missing both on Linux -> runs install-agy-binaries.sh with full install (no -only flag)
      let lsReady = false;
      let agyReady = false;
      const recordedCalls: Array<{ script: string; args: string[]; platform: string }> = [];
      const installedBoth = await ensureAgyBinaries({
        platform: "linux",
        autoInstall: true,
        checkLs: () => (lsReady ? "/home/user/.local/share/antigravity/resources/bin/language_server" : null),
        checkAgy: () => (agyReady ? "/home/user/.local/bin/agy" : null),
        runScript: async (script, args, platform) => {
          recordedCalls.push({ script, args, platform });
          lsReady = true;
          agyReady = true;
        },
      });
      assert.equal(installedBoth.installed, true);
      assert.equal(recordedCalls.length, 1);
      assert.match(recordedCalls[0].script, /scripts\/install-agy-binaries\.sh$/);
      assert.deepEqual(recordedCalls[0].args, []);

      // Missing only language_server on Windows -> passes -LsOnly to install-agy-binaries.ps1
      let winLsReady = false;
      const winCalls: Array<{ script: string; args: string[]; platform: string }> = [];
      const installedWin = await ensureAgyBinaries({
        platform: "win32",
        autoInstall: true,
        checkLs: () => (winLsReady ? "C:\\Users\\u\\AppData\\Local\\antigravity-ls\\resources\\bin\\language_server.exe" : null),
        checkAgy: () => "C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe",
        runScript: async (script, args, platform) => {
          winCalls.push({ script, args, platform });
          winLsReady = true;
        },
      });
      assert.equal(installedWin.installed, true);
      assert.match(winCalls[0].script, /scripts[\\/]install-agy-binaries\.ps1$/);
      assert.deepEqual(winCalls[0].args, ["-LsOnly"]);

      // Disabled auto-install fails clearly
      await assert.rejects(
        () =>
          ensureAgyBinaries({
            platform: "darwin",
            autoInstall: false,
            checkLs: () => null,
            checkAgy: () => null,
          }),
        /auto-install is disabled/,
      );

      // Default without explicit options.autoInstall or env vars must be true
      const prevTux = process.env.TUXEVIL_ROTATOR_AGY_AUTO_INSTALL;
      const prevPi = process.env.PI_ROTATOR_AGY_AUTO_INSTALL;
      const prevAnti = process.env.ANTIGRAVITY_AGY_AUTO_INSTALL;
      const prevBare = process.env.AGY_AUTO_INSTALL;
      delete process.env.TUXEVIL_ROTATOR_AGY_AUTO_INSTALL;
      delete process.env.PI_ROTATOR_AGY_AUTO_INSTALL;
      delete process.env.ANTIGRAVITY_AGY_AUTO_INSTALL;
      delete process.env.AGY_AUTO_INSTALL;
      try {
        assert.equal(DEFAULT_AGY_AUTO_INSTALL, true);
        assert.equal(isAgyAutoInstallEnabled(), true);

        let defaultRan = false;
        let ready = false;
        const resDefault = await ensureAgyBinaries({
          platform: "linux",
          checkLs: () => (ready ? "/home/user/.local/share/antigravity/resources/bin/language_server" : null),
          checkAgy: () => "/home/user/.local/bin/agy",
          runScript: async () => {
            defaultRan = true;
            ready = true;
          },
        });
        assert.equal(defaultRan, true);
        assert.equal(resDefault.installed, true);

        process.env.AGY_AUTO_INSTALL = "false";
        assert.equal(isAgyAutoInstallEnabled(), false);
        await assert.rejects(
          () =>
            ensureAgyBinaries({
              platform: "linux",
              checkLs: () => null,
              checkAgy: () => null,
            }),
          /auto-install is disabled/,
        );
      } finally {
        if (prevTux === undefined) delete process.env.TUXEVIL_ROTATOR_AGY_AUTO_INSTALL;
        else process.env.TUXEVIL_ROTATOR_AGY_AUTO_INSTALL = prevTux;
        if (prevPi === undefined) delete process.env.PI_ROTATOR_AGY_AUTO_INSTALL;
        else process.env.PI_ROTATOR_AGY_AUTO_INSTALL = prevPi;
        if (prevAnti === undefined) delete process.env.ANTIGRAVITY_AGY_AUTO_INSTALL;
        else process.env.ANTIGRAVITY_AGY_AUTO_INSTALL = prevAnti;
        if (prevBare === undefined) delete process.env.AGY_AUTO_INSTALL;
        else process.env.AGY_AUTO_INSTALL = prevBare;
      }
    });

    it("refreshes AGY models on refreshModelCatalogs with fallback and restores persisted catalog across restarts", async () => {
      await initDb();
      const origFetchQuota = antigravityAgyAdapter.fetchQuota;
      const attempted: string[] = [];
      antigravityAgyAdapter.fetchQuota = async (account) => {
        attempted.push(account.config.email);
        if (account.config.email === "first@agy.test") {
          throw new Error("simulated first-account vault miss");
        }
        agyModelCatalog.updateModels([
          {
            id: "gemini-4-hydrogen-xhigh",
            modelEnum: "MODEL_GOOGLE_GEMINI_4_HYDROGEN_XHIGH",
            displayName: "Gemini 4 Hydrogen (XHigh)",
            quotaPool: AGY_QUOTA_POOL_GEMINI,
            contextWindow: 1_048_576,
            supportsImages: true,
          },
          {
            id: "claude-sonnet-5-5-high",
            modelEnum: "MODEL_CLAUDE_5_5_SONNET_HIGH",
            displayName: "Claude Sonnet 5.5 (High)",
            quotaPool: AGY_QUOTA_POOL_CLAUDE,
            contextWindow: 200_000,
          },
        ]);
      };

      const agyConfig = {
        proxyPort: 51200,
        requestsPerRotation: 0,
        rotateOnQuotaDrop: 0,
        quotaPollIntervalMs: 300_000,
        routingPolicy: "sticky-quota",
        accounts: [
          {
            email: "first@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-first",
                refreshToken: "rt-1",
              },
            ],
          },
          {
            email: "second@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-second",
                refreshToken: "rt-2",
              },
            ],
          },
        ],
      } as unknown as Config;

      let rotator1: any;
      let rotator2: any;
      try {
        rotator1 = new AccountRotator(agyConfig);
        rotator1.stopQuotaPolling();
        await rotator1.refreshModelCatalogs();

        assert.deepEqual(attempted, ["first@agy.test", "second@agy.test"]);
        assert.deepEqual(rotator1.getAgyModels(), [
          "gemini-4-hydrogen-xhigh",
          "claude-sonnet-5-5-high",
        ]);

        await rotator1.saveState();
        agyModelCatalog.clearForTest();

        rotator2 = new AccountRotator(agyConfig);
        rotator2.stopQuotaPolling();
        assert.deepEqual(rotator2.getAgyModels(), [
          "gemini-4-hydrogen-xhigh",
          "claude-sonnet-5-5-high",
        ]);
        assert.equal(agyModelCatalog.hasModel("gemini-4-hydrogen-xhigh"), true);
        assert.equal(agyModelCatalog.getModel("claude-sonnet-5-5-high")?.contextWindow, 200_000);
      } finally {
        antigravityAgyAdapter.fetchQuota = origFetchQuota;
        for (const r of [rotator1, rotator2]) {
          if (r?.stateSaveTimer) {
            clearTimeout(r.stateSaveTimer);
            r.stateSaveTimer = null;
          }
        }
      }
    });

    it("flushes early HTTP 200 SSE headers on slow unary GetModelResponse while preserving fast pre-header errors", async () => {
      // 1. Fast pre-header RPC error returns exact status (429) for rotation
      const fastErr = await forwardUnaryWithPreheaderGrace({
        rpcPromise: Promise.reject(new AgyRpcError("resource_exhausted", "rate limited")),
        endpoint: "https://127.0.0.1:42000",
        model: "gemini-4-neon-xhigh",
        graceMs: 50,
      });
      assert.equal(fastErr.result.response.status, 429);
      await fastErr.completed;

      // 2. Slow unary RPC returns 200 text/event-stream immediately after graceMs so keepalives start
      let settleSlow!: (res: { response: string; stopReason: string }) => void;
      const slowRpc = new Promise<{ response: string; stopReason: string }>((resolve) => {
        settleSlow = resolve;
      });
      const deferred = await forwardUnaryWithPreheaderGrace({
        rpcPromise: slowRpc,
        endpoint: "https://127.0.0.1:42000",
        model: "gemini-4-neon-xhigh",
        graceMs: 10,
      });
      assert.equal(deferred.result.response.status, 200);
      assert.match(
        deferred.result.response.headers.get("content-type") ?? "",
        /text\/event-stream/,
      );

      let completedSettled = false;
      void deferred.completed.then(() => {
        completedSettled = true;
      });
      assert.equal(completedSettled, false);

      const reader = deferred.result.response.body!.getReader();
      const firstDeferredChunk = await reader.read();
      assert.equal(firstDeferredChunk.done, false);
      assert.equal(
        new TextDecoder().decode(firstDeferredChunk.value),
        ": keepalive\n\n",
      );

      setTimeout(() => {
        settleSlow({ response: "Deferred tool reply", stopReason: "STOP_REASON_STOP" });
      }, 20);
      const decoder = new TextDecoder();
      let sseBody = "";
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        sseBody += decoder.decode(part.value, { stream: true });
      }
      sseBody += decoder.decode();
      await deferred.completed;
      assert.equal(completedSettled, true);
      const acc = createGoogleStreamAccumulator();
      acc.append(sseBody);
      acc.final();
      assert.equal(acc.getText(), "Deferred tool reply");

      // 3. Late RPC failure after grace window errors the stream cleanly and still settles completed
      let rejectLate!: (err: Error) => void;
      const lateErrRpc = new Promise<{ response: string }>((_, reject) => {
        rejectLate = reject;
      });
      const lateDeferred = await forwardUnaryWithPreheaderGrace({
        rpcPromise: lateErrRpc,
        endpoint: "https://127.0.0.1:42000",
        model: "gemini-4-neon-xhigh",
        graceMs: 10,
      });
      setTimeout(() => rejectLate(new AgyRpcError("unavailable", "upstream died")), 15);
      await assert.rejects(() => lateDeferred.result.response.text(), /upstream died/);
      await lateDeferred.completed;
    });

    it("persists quota bars across restarts, zeroes AGY quota on exhaustion, and restores expired bars at countdown zero", async () => {
      await initDb();
      agyModelCatalog.clearForTest();

      agyModelCatalog.updateModels([
        {
          id: "gemini-4-hydrogen-low",
          modelEnum: "MODEL_GOOGLE_GEMINI_4_HYDROGEN_LOW",
          displayName: "Gemini 4 Hydrogen (Low)",
          quotaPool: AGY_QUOTA_POOL_GEMINI,
          contextWindow: 1_048_576,
        },
      ]);

      const cfg = {
        proxyPort: 51200,
        requestsPerRotation: 0,
        rotateOnQuotaDrop: 0,
        quotaPollIntervalMs: 300_000,
        routingPolicy: "sticky-quota",
        providerOrder: [ANTIGRAVITY_AGY_PROVIDER_ID, "google-antigravity"],
        disabledProviders: ["google-antigravity"],
        accounts: [
          {
            email: "agy-persist@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-agy-persist",
                refreshToken: "rt-agy",
              },
            ],
          },
        ],
      } as unknown as Config;

      let rotator1: any;
      let rotator2: any;
      let rotator3: any;
      try {
        rotator1 = new AccountRotator(cfg);
        rotator1.stopQuotaPolling();
        const acc1 = rotator1.accounts[0];

        // 1. classifyUpstreamResponse parses AGY 429 "Resets in 2h38m48s." (not hardcoded 30m)
        const rateLimitAction = await classifyUpstreamResponse(
          new Response(
            JSON.stringify({
              error: {
                code: 429,
                status: "RESOURCE_EXHAUSTED",
                message:
                  "transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 2h38m48s.",
              },
            }),
            { status: 429 },
          ),
          "https://127.0.0.1:42000",
          acc1,
          "gemini-4-hydrogen-low",
          AGY_QUOTA_POOL_GEMINI,
          ANTIGRAVITY_AGY_PROVIDER_ID,
        );
        assert.equal(rateLimitAction.kind, "rate-limited");
        assert.equal(rateLimitAction.providerResourceExhausted, true);
        assert.equal(rateLimitAction.cooldownMs, ((2 * 60 + 38) * 60 + 48) * 1000);

        // 2. Seed windows (expired 5h in the past + active weekly; plus active 5h about to be exhausted)
        const future5h = new Date(Date.now() + 90_000).toISOString();
        const future7d = new Date(Date.now() + 7 * 24 * 3600_000).toISOString();
        acc1.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 65,
            resetTime: future5h,
            timerType: "5h",
            windows: [
              {
                id: "gemini-5h",
                window: "5h",
                label: "5h limit",
                percentRemaining: 65,
                resetTime: future5h,
                durationMs: 5 * 3600_000,
                active: true,
              },
              {
                id: "gemini-weekly",
                window: "weekly",
                label: "Weekly limit",
                percentRemaining: 90,
                resetTime: future7d,
                durationMs: 7 * 24 * 3600_000,
                active: true,
              },
            ],
          },
        ];
        acc1.lastQuotaPoll = Date.now();

        // 3. markExhausted zeroes AGY quota immediately and sets resetTime
        rotator1.markExhausted(
          acc1,
          "gemini-4-hydrogen-low",
          rateLimitAction.cooldownMs,
          "RESOURCE_EXHAUSTED",
        );
        assert.equal(acc1.quota[0].percentRemaining, 0);
        assert.equal(acc1.quota[0].windows[0].percentRemaining, 0);
        assert.ok(Date.parse(acc1.quota[0].windows[0].resetTime) > Date.now() + 2 * 3600_000);
        await rotator1.saveState();

        // 4. Restart restores persisted quota bars & lastQuotaPoll immediately without polling
        rotator2 = new AccountRotator(cfg);
        rotator2.stopQuotaPolling();
        const statusAfterRestart = rotator2.getStatus();
        assert.equal(statusAfterRestart.accounts[0].quota.length, 1);
        assert.equal(statusAfterRestart.accounts[0].quota[0].percentRemaining, 0);
        assert.equal(statusAfterRestart.accounts[0].quota[0].windows?.[1]?.percentRemaining, 90);

        // 5. When 5h countdown hits 0 (resetTime <= now), bars restore in memory to 100% / dominant active window
        const past5h = new Date(Date.now() - 1000).toISOString();
        rotator2.accounts[0].quota[0].windows![0].resetTime = past5h;
        rotator2.accounts[0].cooldownsByModel[AGY_QUOTA_POOL_GEMINI] = Date.now() - 1000;
        const statusAfterExpiry = rotator2.getStatus();
        const restoredPool = statusAfterExpiry.accounts[0].quota[0];
        assert.equal(restoredPool.windows![0].percentRemaining, 100);
        assert.equal(restoredPool.windows![0].active, false);
        assert.equal(restoredPool.windows![0].resetTime, null);
        // Weekly (90%) is still active, so pool becomes dominant 90% / 7d
        assert.equal(restoredPool.percentRemaining, 90);
        assert.equal(restoredPool.timerType, "7d");

        // 6. When persisted state has ALL windows already elapsed at boot, loadState restores to 100% / fresh
        rotator2.accounts[0].quota[0].windows![1].resetTime = past5h;
        await rotator2.saveState();
        rotator3 = new AccountRotator(cfg);
        rotator3.stopQuotaPolling();
        assert.equal(rotator3.getStatus().accounts[0].quota[0].percentRemaining, 100);
        assert.equal(rotator3.getStatus().accounts[0].quota[0].timerType, "fresh");
      } finally {
        for (const r of [rotator1, rotator2, rotator3]) {
          if (r?.stateSaveTimer) {
            clearTimeout(r.stateSaveTimer);
            r.stateSaveTimer = null;
          }
        }
        agyModelCatalog.clearForTest();
        await setCachedState({ modelAccounts: {}, accounts: {} });
      }
    });

    it("refreshes quota immediately when an account starts serving and after completing a request", async () => {
      await initDb();
      agyModelCatalog.clearForTest();

      agyModelCatalog.updateModels([
        {
          id: "gemini-4-hydrogen-low",
          modelEnum: "MODEL_GOOGLE_GEMINI_4_HYDROGEN_LOW",
          displayName: "Gemini 4 Hydrogen (Low)",
          quotaPool: AGY_QUOTA_POOL_GEMINI,
          contextWindow: 1_048_576,
        },
      ]);

      const origFetchQuota = antigravityAgyAdapter.fetchQuota;
      const origEnsureValid = antigravityAgyAdapter.ensureValidToken;
      let pollCount = 0;
      const observedContexts: Array<{ refreshMode?: string; forceRefresh?: boolean }> = [];
      antigravityAgyAdapter.ensureValidToken = async () => {};
      antigravityAgyAdapter.fetchQuota = async (acc, ctx) => {
        pollCount += 1;
        observedContexts.push({
          refreshMode: ctx.refreshMode,
          forceRefresh: ctx.forceRefresh,
        });
        acc.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: pollCount === 1 ? 100 : 88,
            resetTime: new Date(Date.now() + 5 * 3600_000).toISOString(),
            timerType: "5h",
          },
        ];
        acc.lastQuotaPoll = Date.now();
      };

      const cfg = {
        proxyPort: 51200,
        requestsPerRotation: 0,
        rotateOnQuotaDrop: 0,
        quotaPollIntervalMs: 300_000,
        routingPolicy: "sticky-quota",
        providerOrder: [ANTIGRAVITY_AGY_PROVIDER_ID, "google-antigravity"],
        disabledProviders: ["google-antigravity"],
        accounts: [
          {
            email: "serve-refresh@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-serve-refresh",
                refreshToken: "rt-serve",
              },
            ],
          },
        ],
      } as unknown as Config;

      let rotator: any;
      try {
        rotator = new AccountRotator(cfg);
        rotator.setAgyModels(["gemini-4-hydrogen-low"]);
        // Clear constructor's initial poll timer so only serve-triggered refreshes run
        clearTimeout(rotator.quotaInitialPollTimer);
        rotator.quotaInitialPollTimer = null;
        clearTimeout(rotator.quotaPollTimer);
        rotator.quotaPollTimer = null;

        // First serve triggers immediate background quota poll (full mode when cold)
        const selected = await rotator.getActiveAccount("gemini-4-hydrogen-low", ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(selected?.config.email, "serve-refresh@agy.test");
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(pollCount, 1);
        assert.equal(observedContexts[0]?.refreshMode, "full");
        assert.equal(rotator.accounts[0].quota[0].percentRemaining, 100);

        // Next recordRequest respects the 60s agy debounce inside 60s, then refreshes in quota-only mode
        rotator.lastServeQuotaRefreshAt.set(rotator.accounts[0], Date.now() - 20_000);
        rotator.recordRequest(rotator.accounts[0], "gemini-4-hydrogen-low", ANTIGRAVITY_AGY_PROVIDER_ID);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(pollCount, 1);

        rotator.lastServeQuotaRefreshAt.set(rotator.accounts[0], Date.now() - 65_000);
        rotator.recordRequest(rotator.accounts[0], "gemini-4-hydrogen-low", ANTIGRAVITY_AGY_PROVIDER_ID);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(pollCount, 2);
        assert.equal(observedContexts[1]?.refreshMode, "quota-only");
        assert.equal(observedContexts[1]?.forceRefresh, true);
        assert.equal(rotator.accounts[0].quota[0].percentRemaining, 88);
      } finally {
        rotator?.stopQuotaPolling();
        if (rotator?.stateSaveTimer) {
          clearTimeout(rotator.stateSaveTimer);
          rotator.stateSaveTimer = null;
        }
        antigravityAgyAdapter.fetchQuota = origFetchQuota;
        antigravityAgyAdapter.ensureValidToken = origEnsureValid;
        agyModelCatalog.clearForTest();
        await setCachedState({ modelAccounts: {}, accounts: {} });
      }
    });

    it("refreshes a specific account quota on demand and clears cooldown when Google reports restored quota", async () => {
      await initDb();
      agyModelCatalog.clearForTest();

      const origFetchQuota = antigravityAgyAdapter.fetchQuota;
      const origEnsureValid = antigravityAgyAdapter.ensureValidToken;
      const polled: string[] = [];
      antigravityAgyAdapter.ensureValidToken = async () => {};
      antigravityAgyAdapter.fetchQuota = async (acc) => {
        polled.push(acc.config.email);
        acc.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 100,
            resetTime: null,
            timerType: "fresh",
          },
        ];
        acc.lastQuotaPoll = Date.now();
      };

      const cfg = {
        proxyPort: 51200,
        requestsPerRotation: 0,
        rotateOnQuotaDrop: 0,
        quotaPollIntervalMs: 300_000,
        routingPolicy: "sticky-quota",
        providerOrder: [ANTIGRAVITY_AGY_PROVIDER_ID, "google-antigravity"],
        disabledProviders: ["google-antigravity"],
        accounts: [
          {
            email: "active@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-active",
                refreshToken: "rt-1",
              },
            ],
          },
          {
            email: "reset-early@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-early",
                refreshToken: "rt-2",
              },
            ],
          },
        ],
      } as unknown as Config;

      let rotator: any;
      let server: http.Server | undefined;
      try {
        rotator = new AccountRotator(cfg);
        rotator.stopQuotaPolling();
        // Simulate reset-early@agy.test being exhausted in cooldown from an earlier 429
        rotator.accounts[1].cooldownsByModel[AGY_QUOTA_POOL_GEMINI] = Date.now() + 2 * 3600_000;
        rotator.accounts[1].quotaExhaustedAt = Date.now();
        rotator.accounts[1].quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 0,
            resetTime: new Date(Date.now() + 2 * 3600_000).toISOString(),
            timerType: "5h",
          },
        ];

        server = http.createServer((req, res) => {
          const email = decodeURIComponent((req.url ?? "/").slice(1));
          void serveRefreshQuotaApi(res, rotator, email);
        });
        await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
        const addr = server.address() as { port: number };
        const base = `http://127.0.0.1:${addr.port}`;

        const okRes = await fetch(`${base}/${encodeURIComponent("reset-early@agy.test")}`, {
          method: "POST",
        });
        assert.equal(okRes.status, 200);
        const okJson = (await okRes.json()) as { ok: boolean; email: string; quota?: Array<{ percentRemaining: number }> };
        assert.equal(okJson.ok, true);
        assert.equal(okJson.email, "reset-early@agy.test");
        assert.deepEqual(polled, ["reset-early@agy.test"]);
        assert.equal(okJson.quota?.[0]?.percentRemaining, 100);
        assert.equal(rotator.accounts[1].cooldownsByModel[AGY_QUOTA_POOL_GEMINI], undefined);

        const missingRes = await fetch(`${base}/${encodeURIComponent("missing@agy.test")}`, {
          method: "POST",
        });
        assert.equal(missingRes.status, 404);

        await rotator.disableAccount("reset-early@agy.test");
        const disabledRes = await fetch(`${base}/${encodeURIComponent("reset-early@agy.test")}`, {
          method: "POST",
        });
        assert.equal(disabledRes.status, 409);
      } finally {
        if (server) {
          server.closeAllConnections?.();
          await new Promise<void>((resolve) => server!.close(() => resolve()));
        }
        rotator?.stopQuotaPolling();
        if (rotator?.stateSaveTimer) {
          clearTimeout(rotator.stateSaveTimer);
          rotator.stateSaveTimer = null;
        }
        antigravityAgyAdapter.fetchQuota = origFetchQuota;
        antigravityAgyAdapter.ensureValidToken = origEnsureValid;
        agyModelCatalog.clearForTest();
        await setCachedState({ modelAccounts: {}, accounts: {} });
      }
    });

    it("preserves Google ErrorInfo details in mapRpcErrorToResponse for 403 classification", async () => {
      const validationRaw = JSON.stringify({
        code: "permission_denied",
        message: "Account verification required",
        details: [
          {
            type: "google.rpc.ErrorInfo",
            debug: {
              reason: "VALIDATION_REQUIRED",
              metadata: { validation_url: "https://accounts.google.com/verify/example" },
            },
          },
        ],
      });
      const valResp = mapRpcErrorToResponse(
        new AgyRpcError("permission_denied", "Account verification required", validationRaw),
      );
      assert.equal(valResp.status, 403);
      const valText = await valResp.text();
      assert.equal(
        parseAntigravityValidationRequired(ANTIGRAVITY_AGY_PROVIDER_ID, 403, valText),
        "https://accounts.google.com/verify/example",
      );

      const aiPolicyRaw = JSON.stringify({
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: "Policy required",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "AI_POLICY_REQUIRED",
              metadata: { pa_id: "policy-42" },
            },
          ],
        },
      });
      const policyResp = mapRpcErrorToResponse(
        new AgyRpcError("permission_denied", "Policy required", aiPolicyRaw),
      );
      assert.equal(
        parseAntigravityAiPolicyRequired(ANTIGRAVITY_AGY_PROVIDER_ID, 403, await policyResp.text()),
        "policy-42",
      );

      const locationRaw = JSON.stringify({
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "LOCATION_NOT_ELIGIBLE",
          },
        ],
      });
      const locResp = mapRpcErrorToResponse(
        new AgyRpcError("permission_denied", "Region blocked", locationRaw),
      );
      assert.equal(
        parseAntigravityLocationBlock(ANTIGRAVITY_AGY_PROVIDER_ID, 403, await locResp.text()),
        "LOCATION_NOT_ELIGIBLE",
      );
    });

    it("closes upstream stream before resolving onDone when SSE reader cancels", async () => {
      const events: string[] = [];
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((resolve) => {
        releaseStream = resolve;
      });
      const frames: AsyncIterable<{ deltaText?: string }> = {
        [Symbol.asyncIterator]() {
          let yielded = false;
          return {
            async next() {
              if (!yielded) {
                yielded = true;
                return { value: { deltaText: "chunk-1" }, done: false };
              }
              await streamGate;
              return { value: undefined, done: true };
            },
            async return() {
              events.push("iter-return-start");
              releaseStream();
              await new Promise((r) => setTimeout(r, 15));
              events.push("iter-return-end");
              return { value: undefined, done: true };
            },
          };
        },
      };

      let onDoneAt = -1;
      const resp = createGeminiSseResponseFromStream(
        frames,
        "gemini-4-neon-high",
        () => {
          onDoneAt = events.length;
          events.push("onDone");
        },
        () => {
          events.push("onCancel");
        },
      );

      const reader = resp.body!.getReader();
      const firstChunk = await reader.read();
      assert.equal(firstChunk.done, false);
      await reader.cancel();

      assert.ok(events.includes("onCancel"));
      assert.ok(events.includes("iter-return-end"));
      assert.ok(onDoneAt > events.indexOf("iter-return-end"), `expected onDone after iter-return-end, got ${JSON.stringify(events)}`);
    });

    it("does not evict or reap active language_server handles while inFlight > 0", async () => {
      const manager = new AgyLanguageServerManager();
      const workersMap = (manager as unknown as { workers: Map<string, ManagedLsHandle> }).workers;
      let killedBusy = false;
      let killedIdle = false;

      const makeFakeHandle = (
        accountId: string,
        inFlight: number,
        lastUsedAt: number,
        onKill: () => void,
      ): ManagedLsHandle => ({
        accountId,
        port: 12345,
        baseUrl: "https://127.0.0.1:12345",
        csrfToken: "csrf",
        pid: 99999,
        geminiDir: null,
        mode: "file",
        lastUsedAt,
        inFlight,
        exited: false,
        exitPromise: new Promise(() => {}),
        async kill() {
          onKill();
        },
      });

      const ancient = Date.now() - 60 * 60 * 1000;
      workersMap.set(
        "busy-acc",
        makeFakeHandle("busy-acc", 1, ancient, () => {
          killedBusy = true;
        }),
      );
      workersMap.set(
        "idle-acc",
        makeFakeHandle("idle-acc", 0, ancient + 1000, () => {
          killedIdle = true;
        }),
      );

      const prevMax = process.env.ANTIGRAVITY_AGY_MAX_WORKERS;
      process.env.ANTIGRAVITY_AGY_MAX_WORKERS = "1";
      try {
        await (manager as unknown as { evictIfFull(): Promise<void> }).evictIfFull();
        assert.equal(killedIdle, true, "idle worker should be evicted");
        assert.equal(killedBusy, false, "active in-flight worker must not be evicted");
        assert.equal(workersMap.has("busy-acc"), true);

        await (manager as unknown as { reapIdleWorkers(): Promise<void> }).reapIdleWorkers();
        assert.equal(killedBusy, false, "active in-flight worker must not be reaped past idle TTL");
        assert.equal(workersMap.has("busy-acc"), true);
      } finally {
        if (prevMax === undefined) delete process.env.ANTIGRAVITY_AGY_MAX_WORKERS;
        else process.env.ANTIGRAVITY_AGY_MAX_WORKERS = prevMax;
        workersMap.clear();
      }
    });

    it("maps Connect resource_exhausted item-limit errors to HTTP 400 INVALID_ARGUMENT", async () => {
      const rpcErr = new AgyRpcError(
        "resource_exhausted",
        "resource_exhausted: messages exceeds maximum of 256 items (error ID: abc123)",
        JSON.stringify({
          code: "resource_exhausted",
          message: "resource_exhausted: messages exceeds maximum of 256 items (error ID: abc123)",
        }),
      );
      const res = mapRpcErrorToResponse(rpcErr);
      assert.equal(res.status, 400);
      const parsed = (await res.json()) as {
        error?: { code?: number; message?: string; status?: string };
      };
      assert.equal(parsed.error?.code, 400);
      assert.equal(parsed.error?.status, "INVALID_ARGUMENT");
      assert.match(parsed.error?.message ?? "", /messages exceeds maximum of 256 items/);
    });

    it("keeps agy sticky-quota pool pinned on short cooldowns while quota > 0 and keeps pools independent", async () => {
      await initDb();
      await setCachedState({ modelAccounts: {}, accounts: {} });
      agyModelCatalog.clearForTest();
      agyModelCatalog.updateModels([
        {
          id: "gemini-3-flash",
          modelEnum: "MODEL_GOOGLE_GEMINI_3_FLASH",
          displayName: "Gemini 3 Flash",
          quotaPool: AGY_QUOTA_POOL_GEMINI,
          contextWindow: 1_048_576,
        },
        {
          id: "claude-sonnet-4-6",
          modelEnum: "MODEL_CLAUDE_4_6_SONNET",
          displayName: "Claude Sonnet 4.6",
          quotaPool: AGY_QUOTA_POOL_CLAUDE,
          contextWindow: 200_000,
        },
      ]);

      const origFetchQuota = antigravityAgyAdapter.fetchQuota;
      const origEnsureValid = antigravityAgyAdapter.ensureValidToken;
      antigravityAgyAdapter.ensureValidToken = async () => {};
      antigravityAgyAdapter.fetchQuota = async (acc) => {
        const isFirst = acc.config.email === "first@agy.test";
        acc.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: isFirst ? 86 : 100,
            resetTime: null,
            timerType: "5h",
          },
          {
            modelKey: AGY_QUOTA_POOL_CLAUDE,
            displayName: "AGY Claude",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 95,
            resetTime: null,
            timerType: "7d",
          },
        ];
        acc.lastQuotaPoll = Date.now();
      };

      const cfg = {
        proxyPort: 51200,
        requestsPerRotation: 0,
        rotateOnQuotaDrop: 0,
        quotaPollIntervalMs: 300_000,
        routingPolicy: "sticky-quota",
        providerOrder: [ANTIGRAVITY_AGY_PROVIDER_ID, "google-antigravity"],
        disabledProviders: ["google-antigravity"],
        accounts: [
          {
            email: "first@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-first",
                refreshToken: "rt-1",
              },
            ],
          },
          {
            email: "second@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-second",
                refreshToken: "rt-2",
              },
            ],
          },
        ],
      } as unknown as Config;

      let rotator: any;
      try {
        rotator = new AccountRotator(cfg);
        clearTimeout(rotator.quotaInitialPollTimer);
        rotator.quotaInitialPollTimer = null;
        clearTimeout(rotator.quotaPollTimer);
        rotator.quotaPollTimer = null;

        rotator.accounts[0].quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 86,
            resetTime: null,
            timerType: "5h",
          },
          {
            modelKey: AGY_QUOTA_POOL_CLAUDE,
            displayName: "AGY Claude",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 95,
            resetTime: null,
            timerType: "7d",
          },
        ];
        rotator.accounts[1].quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 100,
            resetTime: null,
            timerType: "5h",
          },
          {
            modelKey: AGY_QUOTA_POOL_CLAUDE,
            displayName: "AGY Claude",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 99,
            resetTime: null,
            timerType: "7d",
          },
        ];
        rotator.setAgyModels(["gemini-3-flash", "claude-sonnet-4-6"]);

        // Pin agy:gemini on first@agy.test and agy:claude independently on second@agy.test
        const gemini1 = await rotator.getActiveAccount("gemini-3-flash", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(gemini1?.config.email, "first@agy.test");
        rotator.finishRequest(gemini1, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

        const claudeRotated = await rotator.rotateToNext(
          "claude-sonnet-4-6",
          rotator.accounts[0],
          ANTIGRAVITY_AGY_PROVIDER_ID,
        );
        assert.equal(claudeRotated?.config.email, "second@agy.test");
        const claudeActive = await rotator.getActiveAccount("claude-sonnet-4-6", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(claudeActive?.config.email, "second@agy.test");
        rotator.finishRequest(claudeActive, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);

        // A 60s transient cooldown with 86% quota left must hold agy:gemini instead of spilling onto second@agy.test
        rotator.markExhausted(
          rotator.accounts[0],
          "gemini-3-flash",
          60_000,
          "RESOURCE_EXHAUSTED",
          { zeroQuotaDisplay: false, providerId: ANTIGRAVITY_AGY_PROVIDER_ID },
        );
        const heldDuringShortCooldown = await rotator.getActiveAccount("gemini-3-flash", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(heldDuringShortCooldown, null);
        assert.equal(rotator.modelState.get(AGY_QUOTA_POOL_GEMINI)?.activeAccountIndex, 0);

        // Once the short cooldown expires, requests stay on first@agy.test
        rotator.accounts[0].cooldownsByModel[AGY_QUOTA_POOL_GEMINI] = Date.now() - 1_000;
        const resumed = await rotator.getActiveAccount("gemini-3-flash", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(resumed?.config.email, "first@agy.test");
        rotator.finishRequest(resumed, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

        // agy:claude stayed independently on second@agy.test throughout
        const claudeStillSecond = await rotator.getActiveAccount("claude-sonnet-4-6", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(claudeStillSecond?.config.email, "second@agy.test");
        rotator.finishRequest(claudeStillSecond, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);

        // Cooldowns longer than 10 minutes (> SHARED_ACCOUNT_SHORT_COOLDOWN_MS) still rotate
        rotator.markExhausted(
          rotator.accounts[0],
          "gemini-3-flash",
          15 * 60_000,
          "RESOURCE_EXHAUSTED",
          { zeroQuotaDisplay: false, providerId: ANTIGRAVITY_AGY_PROVIDER_ID },
        );
        const rotatedOnLongCooldown = await rotator.getActiveAccount("gemini-3-flash", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(rotatedOnLongCooldown?.config.email, "second@agy.test");
        rotator.finishRequest(rotatedOnLongCooldown, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

        // Once preferred account recovers, it is restored; if quota hits 0%, even 60s rotates
        rotator.accounts[0].cooldownsByModel[AGY_QUOTA_POOL_GEMINI] = Date.now() - 1_000;
        const restored = await rotator.getActiveAccount("gemini-3-flash", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(restored?.config.email, "first@agy.test");
        rotator.finishRequest(restored, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

        rotator.markExhausted(
          rotator.accounts[0],
          "gemini-3-flash",
          60_000,
          "quota_exhausted",
          { providerId: ANTIGRAVITY_AGY_PROVIDER_ID },
        );
        const rotatedOnZeroQuota = await rotator.getActiveAccount("gemini-3-flash", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(rotatedOnZeroQuota?.config.email, "second@agy.test");
        rotator.finishRequest(rotatedOnZeroQuota, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);
      } finally {
        rotator?.stopQuotaPolling();
        if (rotator?.stateSaveTimer) {
          clearTimeout(rotator.stateSaveTimer);
          rotator.stateSaveTimer = null;
        }
        antigravityAgyAdapter.fetchQuota = origFetchQuota;
        antigravityAgyAdapter.ensureValidToken = origEnsureValid;
        agyModelCatalog.clearForTest();
        await setCachedState({ modelAccounts: {}, accounts: {} });
      }
    });

    it("calls only RetrieveUserQuotaSummary in quota-only mode and forwards forceRefresh", async () => {
      agyModelCatalog.clearForTest();
      const recordedCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const method = (req.url ?? "").split("/").pop() ?? "";
          const raw = Buffer.concat(chunks).toString("utf8");
          const parsedBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          recordedCalls.push({ method, body: parsedBody });
          res.writeHead(200, { "content-type": "application/json" });
          if (method === "GetAuthStatus") {
            res.end(JSON.stringify({ authResult: { hasValidAuth: true, licenseType: "pro" } }));
          } else if (method === "GetUserStatus") {
            res.end(JSON.stringify({ userStatus: { planStatus: { planInfo: { planName: "pro" } } } }));
          } else if (method === "GetAvailableModels") {
            res.end(
              JSON.stringify({
                response: {
                  models: {
                    "gemini-4-hydrogen-low": {
                      displayName: "Gemini 4 Hydrogen (Low)",
                      model: "MODEL_GOOGLE_GEMINI_4_HYDROGEN_LOW",
                      maxTokens: 1_048_576,
                    },
                  },
                },
              }),
            );
          } else if (method === "RetrieveUserQuotaSummary") {
            res.end(
              JSON.stringify({
                response: {
                  groups: [
                    {
                      displayName: "Gemini Models",
                      buckets: [
                        {
                          bucketId: "gemini-5h",
                          window: "5h",
                          remainingFraction: 0.77,
                          resetTime: new Date(Date.now() + 4 * 3600_000).toISOString(),
                        },
                      ],
                    },
                  ],
                },
              }),
            );
          } else {
            res.end("{}");
          }
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as { port: number };
      const fakeHandle = {
        accountId: "sub-quota-mode",
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        csrfToken: "csrf-test",
        pid: 12345,
        geminiDir: null,
        mode: "file" as const,
        lastUsedAt: Date.now(),
        inFlight: 0,
        exited: false,
        exitPromise: new Promise<void>(() => {}),
        async kill() {},
      };

      const lsManager = getAgyLanguageServerManager();
      const origWithHandle = lsManager.withHandle.bind(lsManager);
      (lsManager as unknown as { withHandle: typeof lsManager.withHandle }).withHandle = async (
        _account,
        fn,
      ) => fn(fakeHandle as unknown as ManagedLsHandle, {} as never);

      const account = {
        config: {
          email: "quota-mode@agy.test",
          provider: ANTIGRAVITY_AGY_PROVIDER_ID,
          credentials: [
            {
              provider: ANTIGRAVITY_AGY_PROVIDER_ID,
              providerAccountId: "sub-quota-mode",
              refreshToken: "rt-qm",
            },
          ],
        },
        accessToken: null,
        tokenExpires: 0,
        requestsSinceRotation: 0,
        totalRequests: 0,
        cooldownsByModel: {},
        quotaExhaustedAt: 0,
        quota: [],
        lastQuotaPoll: 0,
        lastUsed: 0,
        lastError: null,
        consecutiveErrors: 0,
        disabled: false,
        flagged: false,
        inFlightRequests: 0,
        inFlightByModel: {},
        healthScore: 1,
        tokenBucket: { tokens: 50, lastRefillAt: Date.now() },
      } as unknown as import("../src/types.js").AccountRuntime;

      const baseCtx = {
        log: () => {},
        markFlagged: () => {},
        reportQuotaPollFlag: () => {},
      };

      try {
        // 1. Full refresh with forceRefresh: true calls all 4 RPCs and passes forceRefresh
        await fetchAgyQuota(account, {
          ...baseCtx,
          refreshMode: "full",
          forceRefresh: true,
        });
        assert.deepEqual(
          recordedCalls.map((c) => c.method).sort(),
          ["GetAuthStatus", "GetAvailableModels", "GetUserStatus", "RetrieveUserQuotaSummary"],
        );
        const modelsCall = recordedCalls.find((c) => c.method === "GetAvailableModels");
        const quotaCall = recordedCalls.find((c) => c.method === "RetrieveUserQuotaSummary");
        assert.equal(modelsCall?.body.forceRefresh, true);
        assert.equal(quotaCall?.body.forceRefresh, true);
        assert.ok(account.lastQuotaPoll > 0);
        assert.ok(agyModelCatalog.getModelIds().includes("gemini-4-hydrogen-low"));

        // 2. Subsequent quota-only refresh calls ONLY RetrieveUserQuotaSummary with forceRefresh
        recordedCalls.length = 0;
        await fetchAgyQuota(account, {
          ...baseCtx,
          refreshMode: "quota-only",
          forceRefresh: true,
        });
        assert.deepEqual(
          recordedCalls.map((c) => c.method),
          ["RetrieveUserQuotaSummary"],
        );
        assert.equal(recordedCalls[0]?.body.forceRefresh, true);
      } finally {
        (lsManager as unknown as { withHandle: typeof lsManager.withHandle }).withHandle = origWithHandle;
        agyModelCatalog.clearForTest();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("keeps mixed uncached toolu_* and cached call_* 253+ message OpenAI histories within AGY_MAX_MESSAGES", () => {
      const messages: Array<Record<string, unknown>> = [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: "Start investigation" },
      ];

      // 9 older uncached Claude turns with assistant prose + toolu_* calls (like mixed session histories)
      for (let i = 0; i < 9; i++) {
        const id = `toolu_bdrk_0${i}`;
        messages.push({
          role: "assistant",
          content: `Running uncached check ${i}`,
          tool_calls: [
            {
              id,
              type: "function",
              function: { name: "run_cmd", arguments: JSON.stringify({ step: i }) },
            },
          ],
        });
        messages.push({ role: "tool", tool_call_id: id, content: `result ${i}` });
      }

      // Follow with ~118 cached Gemini tool turns (total > 255 OpenAI messages)
      for (let i = 0; i < 118; i++) {
        const id = `call_cached_${i}`;
        cacheThoughtSignature(id, `sig_${i}`);
        messages.push({
          role: "assistant",
          content: i % 5 === 0 ? `Checking cached step ${i}` : null,
          tool_calls: [
            {
              id,
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ line: i }) },
            },
          ],
        });
        messages.push({ role: "tool", tool_call_id: id, content: `ok ${i}` });
      }
      messages.push({ role: "user", content: "Summarize final findings" });

      assert.ok(messages.length >= 253, `expected >= 253 messages, got ${messages.length}`);
      const agBody = openAIToAntigravityBody({
        model: "gemini-4-hydrogen-xhigh",
        messages: messages as never,
      });
      const { request } = buildGetModelResponseRequest(
        agBody,
        "MODEL_GOOGLE_GEMINI_4_HYDROGEN_XHIGH",
      );
      const wireMessages = request.messages ?? [];
      assert.ok(
        wireMessages.length <= AGY_MAX_MESSAGES,
        `expected <= ${AGY_MAX_MESSAGES} wire messages, got ${wireMessages.length}`,
      );
      assert.equal(wireMessages.at(-1)?.role, "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER");
      assert.match(wireMessages.at(-1)?.text ?? "", /Summarize final findings/);
    });

    it("folds 320+ message histories to <= AGY_MAX_MESSAGES without orphaning ROLE_TOOL items", () => {
      const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
      for (let i = 0; i < 160; i++) {
        const id = `call_fold_${i}`;
        contents.push({
          role: "user",
          parts: [{ text: `User turn ${i}` }],
        });
        contents.push({
          role: "model",
          parts: [
            { text: `Calling tool ${i}` },
            { functionCall: { id, name: "check_status", args: { i } } },
          ],
        });
        contents.push({
          role: "user",
          parts: [{ functionResponse: { id, name: "check_status", response: { output: `done ${i}` } } }],
        });
      }
      contents.push({ role: "user", parts: [{ text: "Latest user question" }] });

      const { request } = buildGetModelResponseRequest(
        {
          project: "",
          model: "gemini-4-hydrogen-xhigh",
          request: { contents },
        } as never,
        "MODEL_GOOGLE_GEMINI_4_HYDROGEN_XHIGH",
      );
      const wireMessages = request.messages ?? [];
      assert.ok(
        wireMessages.length <= AGY_MAX_MESSAGES,
        `expected <= ${AGY_MAX_MESSAGES} wire messages, got ${wireMessages.length}`,
      );
      assert.equal(wireMessages[0]?.role, "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER");
      assert.match(wireMessages[0]?.text ?? "", /Earlier conversation history/);
      assert.match(wireMessages.at(-1)?.text ?? "", /Latest user question/);

      // Every ROLE_TOOL message in the kept tail must belong to an immediately preceding
      // ROLE_MODEL with toolCalls (or another ROLE_TOOL in the same tool batch).
      for (let idx = 0; idx < wireMessages.length; idx++) {
        const msg = wireMessages[idx];
        if (msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL") {
          assert.ok(idx > 0, "ROLE_TOOL cannot appear at index 0");
          const prev = wireMessages[idx - 1];
          assert.ok(
            prev.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL" ||
              (prev.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL" &&
                Array.isArray(prev.toolCalls) &&
                prev.toolCalls.length > 0),
            `orphaned ROLE_TOOL at index ${idx} preceded by ${prev.role}`,
          );
        }
      }
    });

    it("collapses a single tool batch larger than the cap into a summary within AGY_MAX_MESSAGES", () => {
      // One assistant turn issuing more parallel calls than the cap: the batch
      // cannot be split without orphaning ROLE_TOOL items, so it folds whole.
      const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
        { role: "user", parts: [{ text: "Run the parallel checks" }] },
        {
          role: "model",
          parts: Array.from({ length: 300 }, (_, i) => ({
            functionCall: { id: `par_${i}`, name: "check_status", args: { i } },
          })),
        },
        {
          role: "user",
          parts: Array.from({ length: 300 }, (_, i) => ({
            functionResponse: { id: `par_${i}`, name: "check_status", response: { output: `done ${i}` } },
          })),
        },
        { role: "user", parts: [{ text: "Summarize the parallel results" }] },
      ];

      const { request } = buildGetModelResponseRequest(
        {
          project: "",
          model: "gemini-4-hydrogen-xhigh",
          request: { contents },
        } as never,
        "MODEL_GOOGLE_GEMINI_4_HYDROGEN_XHIGH",
      );
      const wireMessages = request.messages ?? [];
      assert.ok(
        wireMessages.length <= AGY_MAX_MESSAGES,
        `expected <= ${AGY_MAX_MESSAGES} wire messages, got ${wireMessages.length}`,
      );
      assert.equal(wireMessages[0]?.role, "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER");
      assert.match(wireMessages[0]?.text ?? "", /Earlier conversation history/);
      const joined = wireMessages.map((m) => m.text ?? "").join("\n");
      assert.match(joined, /Summarize the parallel results/, "the latest user turn stays in the folded payload");
    });

    it("keeps interleaved USER turns between parallel tool calls and results atomic during 256-message folding", () => {
      // Reproduces a 400+ message history where a parallel tool call batch is
      // separated by a USER turn (e.g. tool image/steering) right on the 256 fold boundary.
      const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
      for (let i = 0; i < 120; i++) {
        const idA = `call_interleaved_${i}_0`;
        const idB = `call_interleaved_${i}_1`;
        contents.push({
          role: "user",
          parts: [{ text: `Turn ${i}` }],
        });
        contents.push({
          role: "model",
          parts: [
            { functionCall: { id: idA, name: "tool_a", args: { i } } },
            { functionCall: { id: idB, name: "tool_b", args: { i } } },
          ],
        });
        // First tool response paired with user text produces [TOOL(idA), USER(text)],
        // followed by [TOOL(idB)] in the next turn.
        contents.push({
          role: "user",
          parts: [
            { functionResponse: { id: idA, name: "tool_a", response: { output: `a-${i}` } } },
            { text: `Note after tool_a ${i}` },
          ],
        });
        contents.push({
          role: "user",
          parts: [
            { functionResponse: { id: idB, name: "tool_b", response: { output: `b-${i}` } } },
          ],
        });
      }
      contents.push({ role: "user", parts: [{ text: "Final question" }] });

      const { request } = buildGetModelResponseRequest(
        {
          project: "",
          model: "gemini-4-neon-xhigh",
          request: { contents },
        } as never,
        "MODEL_GOOGLE_GEMINI_4_NEON_XHIGH",
      );
      const wireMessages = request.messages ?? [];
      assert.ok(wireMessages.length <= AGY_MAX_MESSAGES);
      const seenCallIds = new Set<string>();
      for (let idx = 0; idx < wireMessages.length; idx++) {
        const msg = wireMessages[idx];
        if (msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL" && msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            if (tc.id) seenCallIds.add(tc.id);
          }
        }
        if (msg.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL") {
          assert.ok(
            msg.toolCallId && seenCallIds.has(msg.toolCallId),
            `messages[${idx}] tool_call_id "${msg.toolCallId}" has no matching earlier tool call`,
          );
        }
      }
    });

    it("downgrades orphaned ROLE_TOOL messages without an earlier toolCall declaration to ROLE_USER", () => {
      const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
        { role: "user", parts: [{ text: "Start" }] },
        {
          role: "user",
          parts: [
            { functionResponse: { id: "call_orphan_1", name: "read_file", response: { output: "stale output" } } },
          ],
        },
        {
          role: "model",
          parts: [
            { functionCall: { id: "call_valid_1", name: "read_file", args: { path: "a.ts" } } },
          ],
        },
        {
          role: "user",
          parts: [
            { functionResponse: { id: "call_valid_1", name: "read_file", response: { output: "valid output" } } },
          ],
        },
      ];

      const { request } = buildGetModelResponseRequest(
        {
          project: "",
          model: "gemini-4-neon-xhigh",
          request: { contents },
        } as never,
        "MODEL_GOOGLE_GEMINI_4_NEON_XHIGH",
      );
      const wireMessages = request.messages ?? [];
      const toolMessages = wireMessages.filter((m) => m.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_TOOL");
      assert.deepEqual(
        toolMessages.map((m) => m.toolCallId),
        ["call_valid_1"],
      );
      assert.match(wireMessages[0]?.text ?? "", /Tool\(call_orphan_1\): stale output/);
    });

    it("createDeferredGeminiSseResponseFromUnary emits an immediate SSE keepalive frame", async () => {
      let resolveRpc!: (res: { response: string }) => void;
      const rpc = new Promise<{ response: string }>((resolve) => {
        resolveRpc = resolve;
      });
      const res = createDeferredGeminiSseResponseFromUnary(rpc, "gemini-4-neon-high");
      const reader = res.body!.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);
      assert.equal(new TextDecoder().decode(first.value), ": keepalive\n\n");
      resolveRpc({ response: "done" });
      while (!(await reader.read()).done) {
        // drain
      }
    });

    it("strips oversized thinking_signature (> 65536 bytes) while keeping valid signatures", () => {
      const oversized = "A".repeat(AGY_MAX_THINKING_SIGNATURE_BYTES + 128);
      const valid = "B".repeat(512);
      const { request } = buildGetModelResponseRequest(
        {
          project: "",
          model: "gemini-4-hydrogen-xhigh",
          request: {
            contents: [
              { role: "user", parts: [{ text: "Step 1" }] },
              {
                role: "model",
                parts: [
                  { thought: true, text: "long thought", thoughtSignature: oversized },
                  { functionCall: { id: "c1", name: "read_file", args: { path: "a.ts" } }, thoughtSignature: oversized },
                ],
              },
              {
                role: "user",
                parts: [{ functionResponse: { id: "c1", name: "read_file", response: { ok: true } } }],
              },
              {
                role: "model",
                parts: [
                  { thought: true, text: "short thought", thoughtSignature: valid },
                  { functionCall: { id: "c2", name: "read_file", args: { path: "b.ts" } }, thoughtSignature: valid },
                ],
              },
              {
                role: "user",
                parts: [{ functionResponse: { id: "c2", name: "read_file", response: { ok: true } } }],
              },
              { role: "user", parts: [{ text: "Final" }] },
            ],
          },
        } as never,
        "MODEL_GOOGLE_GEMINI_4_HYDROGEN_XHIGH",
      );
      const modelMsgs = (request.messages ?? []).filter(
        (m) => m.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL",
      );
      assert.equal(modelMsgs.length, 2);
      assert.equal(modelMsgs[0]?.thinkingSignature, undefined);
      assert.equal(modelMsgs[0]?.toolCalls?.[0]?.thinkingSignature, undefined);
      assert.equal(modelMsgs[1]?.thinkingSignature, valid);
      assert.equal(modelMsgs[1]?.toolCalls?.[0]?.thinkingSignature, valid);
    });

    it("surfaces deferred post-header AGY 429 errors so withRotation marks the account exhausted and rotates", async () => {
      let rejectRpc!: (err: unknown) => void;
      const rpcPromise = new Promise<{ response: string }>((_resolve, reject) => {
        rejectRpc = reject;
      });
      const { result: forwarded, completed } = await forwardUnaryWithPreheaderGrace({
        rpcPromise,
        endpoint: "https://127.0.0.1:43210",
        model: "gemini-4-hydrogen-xhigh",
        graceMs: 10,
      });
      assert.equal(forwarded.response.status, 200);
      assert.equal(forwarded.getDeferredErrorResponse?.(), null);

      const originalForward = antigravityAgyAdapter.forwardRequest;
      const originalEnsureToken = antigravityAgyAdapter.ensureValidToken;
      antigravityAgyAdapter.forwardRequest = async () => forwarded;
      antigravityAgyAdapter.ensureValidToken = async () => {};
      const exhaustedCalls: Array<{ model: string; cooldownMs: number; reason: string; zeroQuotaDisplay?: boolean }> = [];
      const account = {
        config: {
          email: "deferred-429@agy.test",
          label: "deferred-429",
          provider: ANTIGRAVITY_AGY_PROVIDER_ID,
          credentials: [{ provider: ANTIGRAVITY_AGY_PROVIDER_ID, refreshToken: "rt" }],
        },
        quota: [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "Gemini Models",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 12,
            resetTime: null,
            timerType: "5h",
          },
        ],
        cooldownsByModel: {},
        inFlightRequests: 0,
        inFlightByModel: {},
        disabled: false,
        flagged: false,
      } as unknown as AccountRuntime;
      const fakeRotator = {
        getConfig: () => ({
          routingPolicy: "sticky-quota",
          maxRetries: 1,
          accounts: [account.config],
        }),
        getAccountCount: () => 1,
        getOllamaModels: () => [],
        getCodexModels: () => [],
        getAgyModels: () => ["gemini-4-hydrogen-xhigh"],
        resolveRequestPoolKey: () => AGY_QUOTA_POOL_GEMINI,
        getActiveAccount: async () => account,
        finishRequest: () => {},
        recordRequest: () => {
          throw new Error("recordRequest should not be called on deferred 429 error");
        },
        markExhausted: (
          _acc: AccountRuntime,
          model: string,
          cooldownMs: number,
          reason: string,
          opts?: { zeroQuotaDisplay?: boolean },
        ) => {
          exhaustedCalls.push({ model, cooldownMs, reason, zeroQuotaDisplay: opts?.zeroQuotaDisplay });
        },
        recordProvider429: () => {},
        rotateToNext: async () => null,
        getConversationLink: () => null,
        linkConversation: () => {},
        recordProxyEvent: () => {},
        getSafetyJitterMs: () => 0,
        getGlobalDelayMs: () => 0,
        recordUpstreamAttempt: () => {},
        markError: () => {},
      } as unknown as AccountRotator;

      try {
        const outcome = await withRotation(
          fakeRotator,
          "gemini-4-hydrogen-xhigh",
          {},
          {
            project: "",
            model: "gemini-4-hydrogen-xhigh",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
          },
          async (res) => {
            const reader = res.body!.getReader();
            const first = await reader.read();
            assert.equal(new TextDecoder().decode(first.value), ": keepalive\n\n");
            rejectRpc(
              new AgyRpcError(
                "resource_exhausted",
                "transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 3h19m15s.",
              ),
            );
            try {
              while (!(await reader.read()).done) {
                // drain until error
              }
            } catch {
              // expected stream error after deferred RPC rejection
            }
            return { streamError: "deferred 429" };
          },
        );
        assert.equal(outcome.ok, true);
        await completed;
        assert.equal(exhaustedCalls.length, 1);
        assert.equal(exhaustedCalls[0]?.zeroQuotaDisplay, true);
        assert.ok(
          exhaustedCalls[0]!.cooldownMs >= (3 * 3600 + 19 * 60) * 1000,
          `expected parsed ~3h19m cooldown, got ${exhaustedCalls[0]!.cooldownMs}`,
        );
      } finally {
        antigravityAgyAdapter.forwardRequest = originalForward;
        antigravityAgyAdapter.ensureValidToken = originalEnsureToken;
      }
    });

    it("handles thrown deferred AgyRpcError 429 from non-streaming onSuccess as 429 exhaustion instead of markError/502", async () => {
      const originalForward = antigravityAgyAdapter.forwardRequest;
      const originalEnsureToken = antigravityAgyAdapter.ensureValidToken;
      let rejectRpc!: (err: unknown) => void;
      const rpcPromise = new Promise<never>((_resolve, reject) => {
        rejectRpc = reject;
      });
      const deferred = forwardUnaryWithPreheaderGrace({
        rpcPromise,
        endpoint: "https://127.0.0.1:46001",
        model: "gemini-4-hydrogen-medium",
        graceMs: 5,
      });

      antigravityAgyAdapter.ensureValidToken = async () => {};
      antigravityAgyAdapter.forwardRequest = async () => {
        const { result } = await deferred;
        return result;
      };

      const exhaustedCalls: Array<{ model: string; cooldownMs: number; reason: string }> = [];
      let markErrorCalls = 0;
      const account = {
        config: { email: "unary-429@example.com", type: "pro", tier: "pro" },
        accessToken: "test-token",
        tokenExpires: Date.now() + 60_000,
        quota: [],
        cooldownsByModel: {},
        lastQuotaPoll: 0,
        lastUsed: 0,
        lastError: null,
        consecutiveErrors: 0,
        disabled: false,
        flagged: false,
        inFlightRequests: 0,
        inFlightByModel: {},
        healthScore: 1,
        tokenBucket: { tokens: 50, lastRefillAt: Date.now() },
      } as unknown as AccountRuntime;

      const fakeRotator = {
        getConfig: () => ({
          routingPolicy: "sticky-quota",
          maxRetries: 1,
          accounts: [account.config],
        }),
        getAccountCount: () => 1,
        getOllamaModels: () => [],
        getCodexModels: () => [],
        getAgyModels: () => ["gemini-4-hydrogen-medium"],
        resolveRequestPoolKey: () => AGY_QUOTA_POOL_GEMINI,
        getActiveAccount: async () => account,
        finishRequest: () => {},
        recordRequest: () => false,
        markExhausted: (_acc: AccountRuntime, model: string, cooldownMs: number, reason: string) => {
          exhaustedCalls.push({ model, cooldownMs, reason });
        },
        recordProvider429: () => {},
        rotateToNext: async () => null,
        getRetryAfterMs: () => 60_000,
        getConversationLink: () => null,
        linkConversation: () => {},
        recordProxyEvent: () => {},
        getSafetyJitterMs: () => 0,
        getGlobalDelayMs: () => 0,
        recordUpstreamAttempt: () => {},
        markError: () => {
          markErrorCalls += 1;
        },
      } as unknown as AccountRotator;

      try {
        const outcome = await withRotation(
          fakeRotator,
          "gemini-4-hydrogen-medium",
          {},
          {
            project: "",
            model: "gemini-4-hydrogen-medium",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
          },
          async (res) => {
            setTimeout(() => {
              rejectRpc(
                new AgyRpcError(
                  "resource_exhausted",
                  "transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 3h25m57s.",
                ),
              );
            }, 15);
            return await res.text();
          },
        );
        assert.equal(outcome.ok, false);
        assert.equal(outcome.status, 429);
        assert.equal(outcome.retryAfterMs, 60_000);
        assert.equal(markErrorCalls, 0);
        assert.equal(exhaustedCalls.length, 1);
        assert.ok(exhaustedCalls[0]!.cooldownMs >= (3 * 3600 + 25 * 60) * 1000);
      } finally {
        antigravityAgyAdapter.forwardRequest = originalForward;
        antigravityAgyAdapter.ensureValidToken = originalEnsureToken;
      }
    });

    it("defaults getAgyInferenceTimeoutMs to 240000ms and honors TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS", () => {
      const prev = process.env.TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS;
      try {
        delete process.env.TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS;
        assert.equal(getAgyInferenceTimeoutMs(), 240_000);
        process.env.TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS = "300000";
        assert.equal(getAgyInferenceTimeoutMs(), 300_000);
        process.env.TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS = "invalid";
        assert.equal(getAgyInferenceTimeoutMs(), 240_000);
      } finally {
        if (prev === undefined) delete process.env.TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS;
        else process.env.TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS = prev;
      }
    });

    it("recycleWorkerHandle evicts wedged handles and kills retired workers immediately on <=1 inFlight or repeated timeouts", async () => {
      const vault = new AgyAccountVault();
      const manager = new AgyLanguageServerManager(vault);
      let killCount1 = 0;
      const busyHandle: ManagedLsHandle = {
        accountId: "acc-wedged",
        port: 41001,
        pid: 99001,
        geminiDir: null,
        mode: "file",
        baseUrl: "https://127.0.0.1:41001",
        csrfToken: "csrf-1",
        lastUsedAt: Date.now(),
        inFlight: 2,
        consecutiveTimeouts: 0,
        retired: false,
        exited: false,
        exitPromise: Promise.resolve(),
        kill: async () => {
          killCount1 += 1;
          busyHandle.exited = true;
        },
      };
      (manager as unknown as { workers: Map<string, ManagedLsHandle> }).workers.set("acc-wedged", busyHandle);

      manager.recycleWorkerHandle("acc-wedged", busyHandle, "timeout 1");
      assert.equal(
        (manager as unknown as { workers: Map<string, ManagedLsHandle> }).workers.has("acc-wedged"),
        false,
      );
      assert.equal(busyHandle.retired, true);
      assert.equal(busyHandle.consecutiveTimeouts, 1);
      assert.equal(killCount1, 0);

      manager.recycleWorkerHandle("acc-wedged", busyHandle, "timeout 2");
      assert.equal(busyHandle.consecutiveTimeouts, 2);
      assert.equal(killCount1, 1);

      let killCount2 = 0;
      const singleHandle: ManagedLsHandle = {
        ...busyHandle,
        accountId: "acc-single",
        pid: 99002,
        inFlight: 1,
        consecutiveTimeouts: 0,
        retired: false,
        exited: false,
        kill: async () => {
          killCount2 += 1;
          singleHandle.exited = true;
        },
      };
      (manager as unknown as { workers: Map<string, ManagedLsHandle> }).workers.set("acc-single", singleHandle);
      manager.recycleWorkerHandle("acc-single", singleHandle, "timeout single");
      assert.equal(
        (manager as unknown as { workers: Map<string, ManagedLsHandle> }).workers.has("acc-single"),
        false,
      );
      assert.equal(singleHandle.retired, true);
      assert.equal(killCount2, 1);
    });

    it("forwardUnaryWithPreheaderGrace notifies onRpcError when deadline_exceeded settles after grace", async () => {
      let rejectRpc!: (err: unknown) => void;
      const rpcPromise = new Promise<never>((_resolve, reject) => {
        rejectRpc = reject;
      });
      const seenErrors: unknown[] = [];
      const { result, completed } = await forwardUnaryWithPreheaderGrace({
        rpcPromise,
        endpoint: "https://127.0.0.1:41002",
        model: "gemini-4-hydrogen-medium",
        graceMs: 5,
        onRpcError: (err) => {
          seenErrors.push(err);
        },
      });
      assert.equal(result.response.status, 200);
      rejectRpc(new AgyRpcError("deadline_exceeded", "timed out after 240000ms"));
      await result.response.text().catch(() => "");
      await completed;
      assert.equal(seenErrors.length, 1);
      assert.ok(seenErrors[0] instanceof AgyRpcError);
      assert.equal((seenErrors[0] as AgyRpcError).connectCode, "deadline_exceeded");
    });

    it("withRotation does not count post-keepalive aborted streams as successful recordRequest", async () => {
      const account = {
        config: {
          email: "aborted@example.com",
          enabled: true,
          type: "pro",
          tier: "pro",
          providers: { [ANTIGRAVITY_AGY_PROVIDER_ID]: {} },
        },
        accessToken: "test-token",
        tokenExpires: Date.now() + 60_000,
        quota: [],
        cooldownsByModel: {},
        lastQuotaPoll: 0,
        lastUsed: 0,
        lastError: null,
        consecutiveErrors: 0,
        disabled: false,
        flagged: false,
        inFlightRequests: 0,
        inFlightByModel: {},
        healthScore: 1,
        tokenBucket: { tokens: 50, lastRefillAt: Date.now() },
      } as unknown as AccountRuntime;
      let recordRequestCalls = 0;
      const logMessages: string[] = [];
      const originalForward = antigravityAgyAdapter.forwardRequest;
      const originalEnsureToken = antigravityAgyAdapter.ensureValidToken;
      antigravityAgyAdapter.ensureValidToken = async () => {};
      antigravityAgyAdapter.forwardRequest = async () => ({
        endpoint: "https://127.0.0.1:41999",
        response: new Response(": keepalive\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      });
      const fakeRotator = {
        getConfig: () => ({
          routingPolicy: "sticky-quota",
          maxRetries: 1,
          accounts: [account.config],
        }),
        getAccountCount: () => 1,
        getOllamaModels: () => [],
        getCodexModels: () => [],
        getAgyModels: () => ["gemini-4-hydrogen-medium"],
        resolveRequestPoolKey: () => AGY_QUOTA_POOL_GEMINI,
        getActiveAccount: async () => account,
        finishRequest: () => {},
        recordUpstreamAttempt: () => {},
        getGlobalDelayMs: () => 0,
        getSafetyJitterMs: () => 0,
        getRetryAfterMs: () => 0,
        recordProxyEvent: (msg: string) => {
          logMessages.push(msg);
        },
        recordLatency: () => {},
        markExhausted: () => {},
        markError: () => {},
        recordRequest: () => {
          recordRequestCalls += 1;
          return false;
        },
        rotateToNext: async () => {},
      } as unknown as AccountRotator;

      try {
        const outcome = await withRotation(
          fakeRotator,
          "gemini-4-hydrogen-medium",
          {},
          {
            project: "",
            model: "gemini-4-hydrogen-medium",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
          },
          async (res) => {
            await res.text();
            return { text: "", inputTokens: 0, outputTokens: 0, aborted: true };
          },
        );
        assert.equal(outcome.ok, true, JSON.stringify(outcome));
        assert.equal(recordRequestCalls, 0);
        assert.ok(logMessages.some((m) => m.includes("status=499") && m.includes("client-aborted")));
      } finally {
        antigravityAgyAdapter.forwardRequest = originalForward;
        antigravityAgyAdapter.ensureValidToken = originalEnsureToken;
      }
    });

    it("tracks per-account AGY model ownership, skips accounts lacking a model, and treats missing polled AGY pools as 0%", async () => {
      await initDb();
      await setCachedState({ modelAccounts: {}, accounts: {} });
      agyModelCatalog.clearForTest();

      const cfg = {
        proxyPort: 51200,
        requestsPerRotation: 0,
        rotateOnQuotaDrop: 0,
        quotaPollIntervalMs: 300_000,
        routingPolicy: "sticky-quota",
        providerOrder: [ANTIGRAVITY_AGY_PROVIDER_ID],
        accounts: [
          {
            email: "no-neon@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            tier: "pro",
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-no-neon",
                refreshToken: "rt-1",
              },
            ],
          },
          {
            email: "has-neon@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            tier: "pro",
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-has-neon",
                refreshToken: "rt-2",
              },
            ],
          },
        ],
      } as unknown as Config;

      let rotator: any;
      let rotator2: any;
      try {
        rotator = new AccountRotator(cfg);
        rotator.stopQuotaPolling();
        rotator.ensureValidToken = async () => {};
        rotator.ensureValidTokenForModel = async () => {};

        const [acc0, acc1] = rotator.accounts;
        acc0.lastQuotaPoll = Date.now();
        acc0.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 7,
            resetTime: null,
            timerType: "5h",
          },
        ];
        acc1.lastQuotaPoll = Date.now();
        acc1.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 99,
            resetTime: null,
            timerType: "7d",
          },
          {
            modelKey: AGY_QUOTA_POOL_CLAUDE,
            displayName: "AGY Claude",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 98,
            resetTime: null,
            timerType: "7d",
          },
        ];

        const noNeonEntries = extractModelsFromGetAvailableModelsResponse({
          response: {
            models: {
              "gemini-4-hydrogen-xhigh": { model: "MODEL_PLACEHOLDER_M500" },
            },
          },
        });
        const hasNeonEntries = extractModelsFromGetAvailableModelsResponse({
          response: {
            models: {
              "gemini-4-hydrogen-xhigh": { model: "MODEL_PLACEHOLDER_M500" },
              "gemini-4-neon-xhigh": { model: "MODEL_PLACEHOLDER_M535" },
            },
          },
        });
        agyModelCatalog.updateModels([...noNeonEntries, ...hasNeonEntries]);
        agyModelCatalog.setAccountModels(getAccountIdentity(acc0), noNeonEntries);
        agyModelCatalog.setAccountModels(getAccountIdentity(acc1), hasNeonEntries);
        rotator.setAgyModels(agyModelCatalog.getModelIds());

        // Pin sticky-quota initially to acc0 (7% gemini)
        const hydrogenAcc = await rotator.getActiveAccount(
          "gemini-4-hydrogen-xhigh",
          undefined,
          ANTIGRAVITY_AGY_PROVIDER_ID,
        );
        assert.equal(hydrogenAcc?.config.email, "no-neon@agy.test");
        rotator.finishRequest(hydrogenAcc, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

        // Missing agy:claude pool after polling must evaluate to 0% and route to acc1
        const statusBefore = rotator.getStatus();
        assert.notEqual(statusBefore.activeAccounts[AGY_QUOTA_POOL_CLAUDE], "no-neon@agy.test");
        const claudeAcc = await rotator.getActiveAccount(
          AGY_QUOTA_POOL_CLAUDE,
          undefined,
          ANTIGRAVITY_AGY_PROVIDER_ID,
        );
        assert.equal(claudeAcc?.config.email, "has-neon@agy.test");
        rotator.finishRequest(claudeAcc, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);

        // Pin gemini pool back to acc0 for neon check
        rotator.modelState.set(AGY_QUOTA_POOL_GEMINI, {
          activeAccountIndex: 0,
          stickyAccountIndex: 0,
          quotaAtRotationStart: 7,
          requestsOnActiveAccount: 0,
        });

        // Account lacking gemini-4-neon-xhigh must not be picked
        const neonAcc = await rotator.getActiveAccount(
          "gemini-4-neon-xhigh",
          undefined,
          ANTIGRAVITY_AGY_PROVIDER_ID,
        );
        assert.equal(neonAcc?.config.email, "has-neon@agy.test");
        rotator.finishRequest(neonAcc, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

        // Verify persistence preserves per-account AGY ownership across restarts
        await rotator.saveState();
        const saved = getCachedState();
        assert.ok(saved?.agyModelOwnership?.[getAccountIdentity(acc0)]);
        assert.ok(saved?.agyModelOwnership?.[getAccountIdentity(acc1)]);

        agyModelCatalog.clearForTest();
        rotator2 = new AccountRotator(cfg);
        rotator2.stopQuotaPolling();
        assert.equal(
          agyModelCatalog.accountHasModel(getAccountIdentity(acc0), "gemini-4-neon-xhigh"),
          false,
        );
        assert.equal(
          agyModelCatalog.accountHasModel(getAccountIdentity(acc1), "gemini-4-neon-xhigh"),
          true,
        );
      } finally {
        rotator?.stopQuotaPolling();
        rotator2?.stopQuotaPolling();
        if (rotator?.stateSaveTimer) {
          clearTimeout(rotator.stateSaveTimer);
          rotator.stateSaveTimer = null;
        }
        if (rotator2?.stateSaveTimer) {
          clearTimeout(rotator2.stateSaveTimer);
          rotator2.stateSaveTimer = null;
        }
        agyModelCatalog.clearForTest();
        await setCachedState({ modelAccounts: {}, accounts: {} });
      }
    });

    it("excludes AGY account on 500 model-not-found without counting markError and rotates instead of self-rotating", async () => {
      await initDb();
      await setCachedState({ modelAccounts: {}, accounts: {} });
      agyModelCatalog.clearForTest();
      agyModelCatalog.updateModels([
        {
          id: "gemini-4-neon-xhigh",
          modelEnum: "MODEL_PLACEHOLDER_M535",
          displayName: "Gemini 4 Neon XHigh",
          quotaPool: AGY_QUOTA_POOL_GEMINI,
          contextWindow: 1_048_576,
        },
      ]);

      const cfg = {
        proxyPort: 51200,
        requestsPerRotation: 0,
        rotateOnQuotaDrop: 0,
        quotaPollIntervalMs: 300_000,
        routingPolicy: "sticky-quota",
        providerOrder: [ANTIGRAVITY_AGY_PROVIDER_ID],
        accounts: [
          {
            email: "first@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            tier: "pro",
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-first-500",
                refreshToken: "rt-1",
              },
            ],
          },
          {
            email: "second@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            tier: "pro",
            credentials: [
              {
                provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                providerAccountId: "sub-second-500",
                refreshToken: "rt-2",
              },
            ],
          },
        ],
      } as unknown as Config;

      const origForward = antigravityAgyAdapter.forwardRequest;
      const origEnsureToken = antigravityAgyAdapter.ensureValidToken;
      let rotator: any;
      const attemptedAccounts: string[] = [];
      try {
        rotator = new AccountRotator(cfg);
        rotator.stopQuotaPolling();
        rotator.ensureValidToken = async () => {};
        rotator.ensureValidTokenForModel = async () => {};
        for (const acc of rotator.accounts) {
          acc.lastQuotaPoll = Date.now();
          acc.quota = [
            {
              modelKey: AGY_QUOTA_POOL_GEMINI,
              displayName: "AGY Gemini",
              providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
              percentRemaining: 80,
              resetTime: null,
              timerType: "5h",
            },
          ];
        }
        rotator.setAgyModels(["gemini-4-neon-xhigh"]);

        // First confirm rotateToNext does NOT self-rotate back to shared acc0
        const firstLease = await rotator.getActiveAccount(
          "gemini-4-neon-xhigh",
          undefined,
          ANTIGRAVITY_AGY_PROVIDER_ID,
        );
        assert.equal(firstLease?.config.email, "first@agy.test");
        rotator.finishRequest(firstLease, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);
        const forcedNext = await rotator.rotateToNext(
          "gemini-4-neon-xhigh",
          rotator.accounts[0],
          ANTIGRAVITY_AGY_PROVIDER_ID,
        );
        assert.equal(forcedNext?.config.email, "second@agy.test");

        // Pin back to acc0 without per-account ownership (acc0 unknown)
        rotator.modelState.set(AGY_QUOTA_POOL_GEMINI, {
          activeAccountIndex: 0,
          stickyAccountIndex: 0,
          quotaAtRotationStart: 80,
          requestsOnActiveAccount: 0,
        });

        antigravityAgyAdapter.ensureValidToken = async () => {};
        antigravityAgyAdapter.forwardRequest = async (acc) => {
          attemptedAccounts.push(acc.config.email);
          if (acc.config.email === "first@agy.test") {
            return {
              endpoint: "https://127.0.0.1:38939",
              response: new Response(
                JSON.stringify({
                  error: {
                    code: 500,
                    message:
                      "unknown model key MODEL_PLACEHOLDER_M535: model not found (error ID: abc)",
                    status: "UNKNOWN",
                  },
                }),
                { status: 500, headers: { "content-type": "application/json" } },
              ),
            };
          }
          return {
            endpoint: "https://127.0.0.1:38940",
            response: new Response(
              'data: {"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n',
              { status: 200, headers: { "content-type": "text/event-stream" } },
            ),
          };
        };

        const outcome = await withRotation(
          rotator,
          "gemini-4-neon-xhigh",
          {},
          {
            project: "",
            model: "gemini-4-neon-xhigh",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
          },
          async (res) => ({ text: await res.text() }),
        );
        assert.equal(outcome.ok, true, JSON.stringify(outcome));
        assert.deepEqual(attemptedAccounts, ["first@agy.test", "second@agy.test"]);
        assert.equal(
          rotator.accounts[0].consecutiveErrors,
          0,
          "model-not-found must not penalize consecutiveErrors",
        );
        assert.equal(
          agyModelCatalog.accountHasModel(
            getAccountIdentity(rotator.accounts[0]),
            "gemini-4-neon-xhigh",
          ),
          false,
        );
      } finally {
        antigravityAgyAdapter.forwardRequest = origForward;
        antigravityAgyAdapter.ensureValidToken = origEnsureToken;
        rotator?.stopQuotaPolling();
        if (rotator?.stateSaveTimer) {
          clearTimeout(rotator.stateSaveTimer);
          rotator.stateSaveTimer = null;
        }
        agyModelCatalog.clearForTest();
        await setCachedState({ modelAccounts: {}, accounts: {} });
      }
    });

    it("rotates claude and gemini independently prioritizing confirmed model first then soonest weekly reset", async () => {
      await initDb();
      await setCachedState({ modelAccounts: {}, accounts: {} });
      agyModelCatalog.clearForTest();

      const now = Date.now();
      const isoInHours = (h: number) => new Date(now + h * 3600_000).toISOString();

      const cfg = {
        proxyPort: 51200,
        requestsPerRotation: 0,
        rotateOnQuotaDrop: 0,
        quotaPollIntervalMs: 300_000,
        routingPolicy: "sticky-quota",
        providerOrder: [ANTIGRAVITY_AGY_PROVIDER_ID],
        accounts: [
          {
            email: "free-late@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            tier: "free",
            credentials: [{ provider: ANTIGRAVITY_AGY_PROVIDER_ID, providerAccountId: "sub-fl", refreshToken: "rt-fl" }],
          },
          {
            email: "pro-unprobed-sooner@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            tier: "pro",
            credentials: [{ provider: ANTIGRAVITY_AGY_PROVIDER_ID, providerAccountId: "sub-pu", refreshToken: "rt-pu" }],
          },
          {
            email: "pro-confirmed-later@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            tier: "pro",
            credentials: [{ provider: ANTIGRAVITY_AGY_PROVIDER_ID, providerAccountId: "sub-pc", refreshToken: "rt-pc" }],
          },
          {
            email: "claude-soonest@agy.test",
            provider: ANTIGRAVITY_AGY_PROVIDER_ID,
            tier: "pro",
            credentials: [{ provider: ANTIGRAVITY_AGY_PROVIDER_ID, providerAccountId: "sub-cs", refreshToken: "rt-cs" }],
          },
        ],
      } as unknown as Config;

      let rotator: any;
      try {
        rotator = new AccountRotator(cfg);
        rotator.stopQuotaPolling();
        rotator.ensureValidToken = async () => {};
        rotator.ensureValidTokenForModel = async () => {};

        const [freeLate, proUnprobed, proConfirmed, claudeSoonest] = rotator.accounts;
        // acc0: free tier, confirmed gemini-4-neon-high, weekly reset in 96h, 5h reset in 1h (5h must NOT beat sooner weekly!)
        freeLate.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 40,
            resetTime: isoInHours(1),
            timerType: "7d",
            windows: [
              { id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 40, resetTime: isoInHours(96), durationMs: 7 * 24 * 3600_000, active: true },
              { id: "5h", window: "5h", label: "5h", percentRemaining: 90, resetTime: isoInHours(1), durationMs: 5 * 3600_000, active: true },
            ],
          },
        ];
        // acc1: unprobed (null ownership), weekly reset in 2h
        proUnprobed.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 80,
            resetTime: isoInHours(2),
            timerType: "7d",
            windows: [
              { id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 80, resetTime: isoInHours(2), durationMs: 7 * 24 * 3600_000, active: true },
            ],
          },
          {
            modelKey: AGY_QUOTA_POOL_CLAUDE,
            displayName: "AGY Claude",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 90,
            resetTime: isoInHours(36),
            timerType: "7d",
            windows: [
              { id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 90, resetTime: isoInHours(36), durationMs: 7 * 24 * 3600_000, active: true },
            ],
          },
        ];
        // acc2: confirmed gemini-4-neon-high + claude-sonnet-5-5-high, weekly reset in 10h
        proConfirmed.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 60,
            resetTime: isoInHours(10),
            timerType: "7d",
            windows: [
              { id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 60, resetTime: isoInHours(10), durationMs: 7 * 24 * 3600_000, active: true },
              { id: "5h", window: "5h", label: "5h", percentRemaining: 100, resetTime: null, durationMs: 5 * 3600_000, active: false },
            ],
          },
          {
            modelKey: AGY_QUOTA_POOL_CLAUDE,
            displayName: "AGY Claude",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 70,
            resetTime: isoInHours(24),
            timerType: "7d",
            windows: [
              { id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 70, resetTime: isoInHours(24), durationMs: 7 * 24 * 3600_000, active: true },
            ],
          },
        ];
        // acc3: gemini 0%, confirmed claude-sonnet-5-5-high with soonest weekly reset (3h)
        claudeSoonest.quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "AGY Gemini",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 0,
            resetTime: isoInHours(3),
            timerType: "7d",
            windows: [
              { id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 0, resetTime: isoInHours(3), durationMs: 7 * 24 * 3600_000, active: true },
            ],
          },
          {
            modelKey: AGY_QUOTA_POOL_CLAUDE,
            displayName: "AGY Claude",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 38,
            resetTime: isoInHours(3),
            timerType: "7d",
            windows: [
              { id: "weekly", window: "weekly", label: "Weekly", percentRemaining: 38, resetTime: isoInHours(3), durationMs: 7 * 24 * 3600_000, active: true },
            ],
          },
        ];

        const confirmedEntries = extractModelsFromGetAvailableModelsResponse({
          response: {
            models: {
              "gemini-4-neon-high": { model: "MODEL_GOOGLE_GEMINI_4_NEON_HIGH" },
              "claude-sonnet-5-5-high": { model: "MODEL_CLAUDE_SONNET_5_5_HIGH" },
            },
          },
        });
        agyModelCatalog.updateModels(confirmedEntries);
        agyModelCatalog.setAccountModels(getAccountIdentity(freeLate), confirmedEntries);
        agyModelCatalog.setAccountModels(getAccountIdentity(proConfirmed), confirmedEntries);
        agyModelCatalog.setAccountModels(getAccountIdentity(claudeSoonest), confirmedEntries);
        rotator.setAgyModels(agyModelCatalog.getModelIds());

        // For gemini-4-neon-high: confirmed acc2 (10h weekly) beats unprobed acc1 (2h weekly) AND beats confirmed free acc0 (96h weekly even with 1h 5h window)
        const pickedGem = await rotator.getActiveAccount("gemini-4-neon-high", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(pickedGem?.config.email, "pro-confirmed-later@agy.test");
        rotator.finishRequest(pickedGem, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);

        // Independently for claude-sonnet-5-5-high: picks claude-soonest (3h weekly) without disturbing agy:gemini pin on acc2
        const pickedClaude = await rotator.getActiveAccount("claude-sonnet-5-5-high", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(pickedClaude?.config.email, "claude-soonest@agy.test");
        rotator.finishRequest(pickedClaude, AGY_QUOTA_POOL_CLAUDE, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(rotator.modelState.get(AGY_QUOTA_POOL_GEMINI)?.activeAccountIndex, 2);
        assert.equal(rotator.modelState.get(AGY_QUOTA_POOL_CLAUDE)?.activeAccountIndex, 3);

        // If all confirmed accounts exhaust gemini, falls back to unprobed acc1 cleanly
        freeLate.quota[0].percentRemaining = 0;
        proConfirmed.quota[0].percentRemaining = 0;
        const fallbackGem = await rotator.getActiveAccount("gemini-4-neon-high", undefined, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.equal(fallbackGem?.config.email, "pro-unprobed-sooner@agy.test");
        rotator.finishRequest(fallbackGem, AGY_QUOTA_POOL_GEMINI, ANTIGRAVITY_AGY_PROVIDER_ID);
      } finally {
        rotator?.stopQuotaPolling();
        if (rotator?.stateSaveTimer) {
          clearTimeout(rotator.stateSaveTimer);
          rotator.stateSaveTimer = null;
        }
        agyModelCatalog.clearForTest();
        await setCachedState({ modelAccounts: {}, accounts: {} });
      }
    });

    it("detects revoked AGY auth on proto3 omitted hasValidAuth, internal 500 not-logged-in errors, and surfaces re-auth in refreshAccountQuota", async () => {
      // 1. mapRpcErrorToResponse converts internal 500 "You are not logged into Antigravity." to 401 UNAUTHENTICATED
      const internalNotLoggedIn = new AgyRpcError(
        "internal",
        "internal: failed to get load code assist response: error getting token source: You are not logged into Antigravity. (error ID: abc)",
      );
      assert.equal(isAgyAuthExpiredError(internalNotLoggedIn.message, internalNotLoggedIn.connectCode), true);
      const mapped = mapRpcErrorToResponse(internalNotLoggedIn);
      assert.equal(mapped.status, 401);
      const mappedBody = (await mapped.json()) as { error?: { code?: number; status?: string } };
      assert.equal(mappedBody.error?.code, 401);
      assert.equal(mappedBody.error?.status, "UNAUTHENTICATED");

      // 2. fetchAgyQuota marks provider invalid on proto3 empty authResult: {} (hasValidAuth omitted = false)
      let mode: "empty-auth" | "internal-500-quota" = "empty-auth";
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const method = (req.url ?? "").split("/").pop() ?? "";
          if (method === "GetAuthStatus") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify(
                mode === "empty-auth"
                  ? { authResult: {} }
                  : { authResult: { hasValidAuth: true } },
              ),
            );
            return;
          }
          if (method === "GetUserStatus") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                userStatus: {
                  cascadeModelConfigData: {
                    errorMessage: "error getting token source: You are not logged into Antigravity.",
                  },
                },
              }),
            );
            return;
          }
          if (method === "GetAvailableModels") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ response: {} }));
            return;
          }
          if (method === "RetrieveUserQuotaSummary") {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                code: "internal",
                message:
                  "internal: failed to get load code assist response: error getting token source: You are not logged into Antigravity.",
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const lsManager = getAgyLanguageServerManager();
      const origWithHandle = lsManager.withHandle.bind(lsManager);
      (lsManager as unknown as { withHandle: typeof lsManager.withHandle }).withHandle = async (
        _acc,
        fn,
      ) =>
        fn(
          {
            accountId: "sub-revoked",
            baseUrl: `http://127.0.0.1:${port}`,
            csrfToken: "csrf-revoked",
            port,
            pid: 99999,
            geminiDir: null,
            mode: "file",
            lastUsedAt: Date.now(),
            inFlight: 1,
            exited: false,
            exitPromise: Promise.resolve(),
            kill: async () => undefined,
          } as ManagedLsHandle,
          { sub: "sub-revoked", email: "revoked@agy.test", credential: {}, authenticated_at: 0, requires_reauth: false },
        );

      const makeAccount = (): AccountRuntime => ({
        config: {
          email: "revoked@agy.test",
          refreshToken: "",
          projectId: "",
          provider: ANTIGRAVITY_AGY_PROVIDER_ID,
          credentials: [
            {
              provider: ANTIGRAVITY_AGY_PROVIDER_ID,
              providerAccountId: "sub-revoked",
              refreshToken: "rt-revoked",
            },
          ],
        },
        accessToken: null,
        tokenExpires: 0,
        requestsSinceRotation: 0,
        totalRequests: 0,
        cooldownsByModel: {},
        quotaExhaustedAt: 0,
        quota: [],
        lastQuotaPoll: 0,
        lastUsed: 0,
        lastError: null,
        consecutiveErrors: 0,
        disabled: false,
        flagged: false,
        inFlightRequests: 0,
        inFlightByModel: {},
        healthScore: 1,
        tokenBucket: { tokens: 15, lastRefillAt: Date.now() },
        allowFreshWindowStartsOverride: false,
        dailyRequestCount: 0,
        dailyRequestDay: "2026-12-12",
      });

      try {
        const invalidCalls: Array<{ providerId: string; reason: string }> = [];
        const baseCtx = {
          log: () => {},
          markFlagged: () => {},
          reportQuotaPollFlag: () => {},
          markProviderInvalid: (_acc: AccountRuntime, providerId: string, reason: string) => {
            invalidCalls.push({ providerId, reason });
          },
          setProviderCooldown: () => {},
        };

        // Case A: proto3 omitted hasValidAuth ({ authResult: {} })
        mode = "empty-auth";
        await fetchAgyQuota(makeAccount(), { ...baseCtx, refreshMode: "full", forceRefresh: true });
        assert.equal(invalidCalls.length, 1);
        assert.equal(invalidCalls[0]?.providerId, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.match(invalidCalls[0]?.reason ?? "", /re-login|expired/i);

        // Case B: GetAuthStatus says true, but RetrieveUserQuotaSummary throws internal 500 "You are not logged into Antigravity."
        invalidCalls.length = 0;
        mode = "internal-500-quota";
        await fetchAgyQuota(makeAccount(), { ...baseCtx, refreshMode: "full", forceRefresh: true });
        assert.equal(invalidCalls.length, 1);
        assert.equal(invalidCalls[0]?.providerId, ANTIGRAVITY_AGY_PROVIDER_ID);
        assert.match(invalidCalls[0]?.reason ?? "", /not logged into Antigravity|expired/i);

        // Case C: rotator.refreshAccountQuota surfaces the re-auth error message instead of generic text
        mode = "empty-auth";
        const origEnsureValid = antigravityAgyAdapter.ensureValidToken;
        antigravityAgyAdapter.ensureValidToken = async () => undefined;
        let rotator: any;
        try {
          rotator = new AccountRotator({
            proxyPort: 51200,
            bindHost: "127.0.0.1",
            routingPolicy: "sticky-quota",
            requestsPerRotation: 0,
            rotateOnQuotaDrop: 0,
            quotaPollIntervalMs: 900_000,
            accounts: [makeAccount().config],
          } as unknown as Config);
          rotator.stopQuotaPolling();
          const result = await rotator.refreshAccountQuota("revoked@agy.test");
          assert.equal(result.ok, false);
          assert.match(result.error ?? "", /re-login|expired/i);
          assert.ok(rotator.accounts[0].invalidProviders?.[ANTIGRAVITY_AGY_PROVIDER_ID]);
        } finally {
          antigravityAgyAdapter.ensureValidToken = origEnsureValid;
          rotator?.stopQuotaPolling();
          if (rotator?.stateSaveTimer) {
            clearTimeout(rotator.stateSaveTimer);
            rotator.stateSaveTimer = null;
          }
          await setCachedState({ modelAccounts: {}, accounts: {} });
        }
      } finally {
        (lsManager as unknown as { withHandle: typeof lsManager.withHandle }).withHandle = origWithHandle;
        server.close();
      }
    });

    it("uses weekly resetTime (not 5h) for summary and cooldown when weekly limit is 0% and 5h has remaining quota", async () => {
      const now = Date.parse("2026-12-12T11:25:00Z");
      const reset5h = "2026-12-12T15:41:48Z";
      const resetWeekly = "2026-12-13T21:33:27Z";

      // 1. parseRetrieveUserQuotaSummary selects weekly reset when weekly=0% and 5h=95%
      const rows = parseRetrieveUserQuotaSummary(
        {
          response: {
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0, resetTime: resetWeekly },
                  { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.95, resetTime: reset5h },
                ],
              },
            ],
          },
        },
        now,
      );
      assert.equal(rows[0]?.percentRemaining, 0);
      assert.equal(rows[0]?.timerType, "7d");
      assert.equal(rows[0]?.resetTime, resetWeekly);

      // 2. When BOTH weekly=0% and 5h=0%, latest blocking window (weekly) still wins
      const bothZero = parseRetrieveUserQuotaSummary(
        {
          response: {
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0, resetTime: resetWeekly },
                  { bucketId: "gemini-5h", window: "5h", remainingFraction: 0, resetTime: reset5h },
                ],
              },
            ],
          },
        },
        now,
      );
      assert.equal(bothZero[0]?.resetTime, resetWeekly);
      assert.equal(bothZero[0]?.timerType, "7d");

      // 3. markExhausted and reconcileExpiredQuotaWindows keep/heal cooldown to the weekly reset
      let rotator: any;
      try {
        rotator = new AccountRotator({
          proxyPort: 51200,
          bindHost: "127.0.0.1",
          routingPolicy: "sticky-quota",
          requestsPerRotation: 0,
          rotateOnQuotaDrop: 0,
          quotaPollIntervalMs: 900_000,
          accounts: [
            {
              email: "weekly-zero@agy.test",
              refreshToken: "",
              projectId: "",
              provider: ANTIGRAVITY_AGY_PROVIDER_ID,
              credentials: [
                {
                  provider: ANTIGRAVITY_AGY_PROVIDER_ID,
                  providerAccountId: "sub-weekly-zero",
                  refreshToken: "rt-weekly-zero",
                },
              ],
            },
          ],
        } as unknown as Config);
        rotator.stopQuotaPolling();
        const futureNow = Date.now();
        const future5h = new Date(futureNow + 4 * 3600_000).toISOString();
        const futureWeeklyMs = futureNow + 34 * 3600_000;
        const futureWeekly = new Date(futureWeeklyMs).toISOString();
        rotator.accounts[0].quota = [
          {
            modelKey: AGY_QUOTA_POOL_GEMINI,
            displayName: "Gemini Models",
            providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
            percentRemaining: 0,
            resetTime: future5h,
            timerType: "7d",
            windows: [
              { id: "gemini-weekly", window: "weekly", label: "Weekly", percentRemaining: 0, resetTime: futureWeekly, durationMs: 7 * 24 * 3600_000, active: true },
              { id: "gemini-5h", window: "5h", label: "5h", percentRemaining: 95, resetTime: future5h, durationMs: 5 * 3600_000, active: true },
            ],
          },
        ];
        rotator.accounts[0].cooldownsByModel[AGY_QUOTA_POOL_GEMINI] = Date.parse(future5h);

        // getStatus() runs reconcileExpiredQuotaWindows -> heals both resetTime and cooldownsByModel to weekly
        const status = rotator.getStatus();
        const accStatus = status.accounts.find((a: any) => a.email === "weekly-zero@agy.test");
        assert.equal(accStatus?.quota[0]?.resetTime, futureWeekly);
        assert.equal(accStatus?.cooldownsByModel[AGY_QUOTA_POOL_GEMINI], futureWeeklyMs);

        // markExhausted with 34h cooldown does not let an active 5h window overwrite quota.resetTime back to 4h
        rotator.markExhausted(rotator.accounts[0], AGY_QUOTA_POOL_GEMINI, 34 * 3600_000, "RESOURCE_EXHAUSTED", {
          providerId: ANTIGRAVITY_AGY_PROVIDER_ID,
          zeroQuotaDisplay: true,
        });
        assert.ok(
          Date.parse(rotator.accounts[0].quota[0].resetTime) >= futureNow + 33 * 3600_000,
          `expected weekly resetTime, got ${rotator.accounts[0].quota[0].resetTime}`,
        );
      } finally {
        rotator?.stopQuotaPolling();
        if (rotator?.stateSaveTimer) {
          clearTimeout(rotator.stateSaveTimer);
          rotator.stateSaveTimer = null;
        }
        await setCachedState({ modelAccounts: {}, accounts: {} });
      }
    });
  });
});
