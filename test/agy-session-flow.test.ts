import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { after, afterEach, before, describe, it } from "node:test";
import type { AccountRuntime } from "../src/types.js";
import { setAntigravityModelsForTest } from "./fixtures/antigravity-catalog.js";

const testDir = mkdtempSync(join(tmpdir(), "tuxevil-agy-session-"));
process.env.TUXEVIL_ROTATOR_DIR = testDir;
process.env.PI_ROTATOR_DIR = testDir;
delete process.env.DATABASE_URL;
delete process.env.TUXEVIL_ROTATOR_DATABASE_URL;
delete process.env.PI_ROTATOR_DATABASE_URL;

const { closeDb, initDb } = await import("../src/db-store.js");
const { getAccountIdentity, getCredentialGeneration } = await import("../src/account-identity.js");
const { AccountRotator } = await import("../src/rotator.js");
const { startProxy } = await import("../src/proxy.js");
const { stopVersionChecker } = await import("../src/version-check.js");
const { stopNotificationPoller } = await import("../src/notification-poller.js");
const { dynamicCatalog } = await import("../src/providers/google-antigravity/dynamic-catalog.js");
const { fetchProviderQuota } = await import("../src/providers/google-antigravity/quota.js");
const { forwardRequest } = await import("../src/providers/google-antigravity/forward.js");
const { resetAgyConversationStateForTest } = await import("../src/providers/google-antigravity/agy-conversation.js");
const {
  emitAgyStartupTelemetryOnce,
  resetClearcutTelemetryStateForTest,
} = await import("../src/providers/google-antigravity/agy-clearcut.js");
const {
  AICODE_ENDPOINTS,
  AICODE_SCOPE,
  AGY_CLI_VERSION,
  ANTIGRAVITY_ENDPOINTS,
  CLEARCUT_LOG_ENDPOINTS,
  CLEARCUT_USER_AGENT,
  DEFAULT_ANTIGRAVITY_USER_AGENT,
  GOOGLE_USERINFO_ENDPOINTS,
  OAUTH_TOKEN_USER_AGENT,
} = await import("../src/types.js");

const origCcpa = [...ANTIGRAVITY_ENDPOINTS];
const origAicode = [...AICODE_ENDPOINTS];
const origUserinfo = [...GOOGLE_USERINFO_ENDPOINTS];
const origClearcut = [...CLEARCUT_LOG_ENDPOINTS];
const origTelemetryEnv = process.env.TUXEVIL_ROTATOR_AGY_TELEMETRY;

// Minimal protobuf wire reader to assert Clearcut payloads accurately.
function readVarint(buf: Buffer, offset: number): { value: bigint; next: number } {
  let shift = 0n;
  let value = 0n;
  let i = offset;
  while (i < buf.length) {
    const b = buf[i++];
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value, next: i };
    shift += 7n;
  }
  throw new Error("truncated varint");
}

function decodeProtoFields(buf: Buffer): Array<{ field: number; wire: number; val: bigint | Buffer }> {
  const fields: Array<{ field: number; wire: number; val: bigint | Buffer }> = [];
  let i = 0;
  while (i < buf.length) {
    const tag = readVarint(buf, i);
    i = tag.next;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 0x7n);
    if (wire === 0) {
      const v = readVarint(buf, i);
      i = v.next;
      fields.push({ field, wire, val: v.value });
    } else if (wire === 2) {
      const len = readVarint(buf, i);
      i = len.next;
      const end = i + Number(len.value);
      fields.push({ field, wire, val: buf.subarray(i, end) });
      i = end;
    } else if (wire === 1) {
      fields.push({ field, wire, val: buf.subarray(i, i + 8) });
      i += 8;
    } else if (wire === 5) {
      fields.push({ field, wire, val: buf.subarray(i, i + 4) });
      i += 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return fields;
}

type RawHttpCapture = {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
};

async function startStub(
  handler: (req: RawHttpCapture) => { status?: number; headers?: Record<string, string>; body?: string },
): Promise<{ server: Server; url: string; captures: RawHttpCapture[] }> {
  const captures: RawHttpCapture[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const entry: RawHttpCapture = {
        method: req.method || "GET",
        url: req.url || "/",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      captures.push(entry);
      const reply = handler(entry);
      res.writeHead(reply.status ?? 200, {
        "Content-Type": "application/json",
        ...reply.headers,
      });
      res.end(reply.body ?? "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${addr.port}`, captures };
}

async function stopStub(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
}

function makeAccount(email = "agy-twin@gmail.com"): AccountRuntime {
  return {
    config: {
      email,
      provider: "google-antigravity",
      refreshToken: `rt-${email}`,
      projectId: "aicode-consumers",
      tier: "pro",
    },
    accessToken: `ya29.${email}`,
    tokenExpires: Date.now() + 3_600_000,
    tokenScopes: [
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/cclog",
      "https://www.googleapis.com/auth/experimentsandconfigs",
      AICODE_SCOPE,
    ],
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
    allowFreshWindowStartsOverride: false,
    dailyRequestCount: 0,
    dailyRequestDay: "2026-12-05",
    healthScore: 1,
    tokenBucket: { tokens: 50, lastRefillAt: Date.now() },
  };
}

describe("agy 1.5.25 twin session flow", () => {
  before(async () => {
    await initDb();
  });

  after(async () => {
    await closeDb();
    rmSync(testDir, { recursive: true, force: true });
  });

  afterEach(() => {
    (ANTIGRAVITY_ENDPOINTS as unknown as string[]).splice(0, ANTIGRAVITY_ENDPOINTS.length, ...origCcpa);
    AICODE_ENDPOINTS.splice(0, AICODE_ENDPOINTS.length, ...origAicode);
    GOOGLE_USERINFO_ENDPOINTS.splice(0, GOOGLE_USERINFO_ENDPOINTS.length, ...origUserinfo);
    CLEARCUT_LOG_ENDPOINTS.splice(0, CLEARCUT_LOG_ENDPOINTS.length, ...origClearcut);
    if (origTelemetryEnv === undefined) delete process.env.TUXEVIL_ROTATOR_AGY_TELEMETRY;
    else process.env.TUXEVIL_ROTATOR_AGY_TELEMETRY = origTelemetryEnv;
    dynamicCatalog.reset();
    resetAgyConversationStateForTest();
    resetClearcutTelemetryStateForTest();
  });

  it("executes the full agy startup/session sequence in order with exact wire headers and bodies", async () => {
    process.env.TUXEVIL_ROTATOR_AGY_TELEMETRY = "on";
    const callOrder: string[] = [];

    const userinfoStub = await startStub((req) => {
      callOrder.push(`userinfo:${req.method}:${req.url}`);
      return { body: JSON.stringify({ id: "104162561355848619506", email: "agy-twin@gmail.com" }) };
    });

    const aicodeStub = await startStub((req) => {
      callOrder.push(`aicode:${req.method}:${req.url}`);
      return {
        body: JSON.stringify({
          experimentConfig: {
            experimentFlags: [
              { name: "use-aicode-mendel", boolValue: true },
              { name: "shadow-call-aicode-mendel", boolValue: true },
            ],
          },
          availableExperiences: [],
        }),
      };
    });

    const clearcutStub = await startStub((req) => {
      callOrder.push(`clearcut:${req.method}:${req.url}`);
      return { body: "" };
    });

    const ccpaStub = await startStub((req) => {
      callOrder.push(`ccpa:${req.method}:${req.url}`);
      if (req.url === "/v1internal:loadCodeAssist") {
        return {
          body: JSON.stringify({
            cloudaicompanionProject: "aicode-consumers",
            currentTier: { id: "free-tier" },
            paidTier: { id: "g1-pro-tier" },
          }),
        };
      }
      if (req.url === "/v1internal:fetchAvailableModels") {
        return {
          body: JSON.stringify({
            models: {
              "gemini-4-neon-high": { quotaInfo: { remainingFraction: 0.9 } },
            },
          }),
        };
      }
      if (req.url === "/v1internal:retrieveUserQuotaSummary") {
        return {
          body: JSON.stringify({
            groups: [
              {
                displayName: "Gemini Models",
                description: "Models within this group: Gemini 4 Neon",
                buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.9 }],
              },
            ],
          }),
        };
      }
      if (req.url === "/v1internal:fetchUserInfo") {
        return { body: JSON.stringify({ userSettings: { telemetryEnabled: true }, regionCode: "CO" }) };
      }
      if (req.url === "/v1internal:listExperiments") {
        return {
          body: JSON.stringify({
            experimentIds: [107145929, 106838234],
            flags: [
              { name: "use-aicode-mendel", boolValue: true },
              { name: "shadow-call-aicode-mendel", boolValue: true },
              { name: "enable-inference-traffic-migration", boolValue: false },
              { name: "generic-system-prompt", boolValue: true },
              { name: "apply-trajectory-acls", boolValue: true },
              { name: "enable-clearcut-upload-gzip", boolValue: true },
            ],
          }),
        };
      }
      return { body: "{}" };
    });

    (ANTIGRAVITY_ENDPOINTS as unknown as string[]).splice(0, ANTIGRAVITY_ENDPOINTS.length, ccpaStub.url);
    AICODE_ENDPOINTS.splice(0, AICODE_ENDPOINTS.length, aicodeStub.url);
    GOOGLE_USERINFO_ENDPOINTS.splice(0, GOOGLE_USERINFO_ENDPOINTS.length, `${userinfoStub.url}/oauth2/v2/userinfo`);
    CLEARCUT_LOG_ENDPOINTS.splice(0, CLEARCUT_LOG_ENDPOINTS.length, `${clearcutStub.url}/log`);

    try {
      const account = makeAccount();
      await fetchProviderQuota(account, {
        log: () => {},
        markFlagged: () => {},
        reportQuotaPollFlag: () => {},
      });

      // Clearcut QOS 2992 runs sequentially right after 2747 finishes in completeAgySessionCycle.
      assert.deepEqual(callOrder.slice(0, 8), [
        "userinfo:GET:/oauth2/v2/userinfo",
        "ccpa:POST:/v1internal:loadCodeAssist",
        "ccpa:POST:/v1internal:fetchAvailableModels",
        "ccpa:POST:/v1internal:retrieveUserQuotaSummary",
        "ccpa:POST:/v1internal:fetchAdminControls",
        "ccpa:POST:/v1internal:fetchUserInfo",
        "ccpa:POST:/v1internal:listExperiments",
        "aicode:GET:/v1alpha:fetchConfig",
      ]);

      // Verify exact userinfo headers
      assert.equal(userinfoStub.captures[0].headers["user-agent"], OAUTH_TOKEN_USER_AGENT);
      assert.equal(userinfoStub.captures[0].headers["content-type"], undefined);

      // Verify exact loadCodeAssist body (only ideType: ANTIGRAVITY)
      const loadReq = ccpaStub.captures.find((c) => c.url === "/v1internal:loadCodeAssist")!;
      assert.deepEqual(JSON.parse(loadReq.body.toString()), { metadata: { ideType: "ANTIGRAVITY" } });
      assert.equal(loadReq.headers["user-agent"], DEFAULT_ANTIGRAVITY_USER_AGENT);

      // Verify exact fetchAdminControls & fetchUserInfo & listExperiments bodies
      const adminReq = ccpaStub.captures.find((c) => c.url === "/v1internal:fetchAdminControls")!;
      assert.deepEqual(JSON.parse(adminReq.body.toString()), { project: "aicode-consumers" });
      const userInfoReq = ccpaStub.captures.find((c) => c.url === "/v1internal:fetchUserInfo")!;
      assert.deepEqual(JSON.parse(userInfoReq.body.toString()), { project: "aicode-consumers" });
      const expReq = ccpaStub.captures.find((c) => c.url === "/v1internal:listExperiments")!;
      assert.deepEqual(JSON.parse(expReq.body.toString()), { project: "aicode-consumers" });

      // Verify fetchConfig GET omits Content-Type: application/json
      assert.equal(aicodeStub.captures[0].headers["content-type"], undefined);
      assert.equal(aicodeStub.captures[0].headers["user-agent"], DEFAULT_ANTIGRAVITY_USER_AGENT);

      // Verify persisted session state
      assert.equal(account.agySession?.regionCode, "CO");
      assert.equal(account.agySession?.userInfo?.id, "104162561355848619506");
      assert.equal(account.aicodeEligibility?.userTierId, "g1-pro-tier");

      // Verify Clearcut startup (2747) + QOS (2992) protobuf payloads
      assert.equal(clearcutStub.captures.length, 2);
      const startupReq = clearcutStub.captures[0];
      assert.equal(startupReq.headers["user-agent"], CLEARCUT_USER_AGENT);
      assert.equal(startupReq.headers["content-type"], "application/octet-stream");
      const startupBuf = startupReq.headers["content-encoding"] === "gzip"
        ? gunzipSync(startupReq.body)
        : startupReq.body;
      const lr1 = decodeProtoFields(startupBuf);
      assert.equal(lr1.find((f) => f.field === 2)?.val, 2747n);
      const evs1 = lr1.filter((f) => f.field === 3).map((f) => decodeProtoFields(f.val as Buffer));
      assert.equal(evs1.length, 2);
      const firstExt = decodeProtoFields(evs1[0].find((f) => f.field === 6)!.val as Buffer);
      assert.equal((firstExt.find((f) => f.field === 16)?.val as Buffer).toString(), "antigravity");
      assert.equal((firstExt.find((f) => f.field === 17)?.val as Buffer).toString(), AGY_CLI_VERSION);
      assert.equal((firstExt.find((f) => f.field === 22)?.val as Buffer).toString(), "g1-pro-tier");
      assert.equal((firstExt.find((f) => f.field === 25)?.val as Buffer).toString(), "CO");
      assert.equal((firstExt.find((f) => f.field === 27)?.val as Buffer).toString(), "cli");

      const qosReq = clearcutStub.captures[1];
      const lr2 = decodeProtoFields(qosReq.body);
      assert.equal(lr2.find((f) => f.field === 2)?.val, 2992n);
    } finally {
      await Promise.all([
        stopStub(userinfoStub.server),
        stopStub(aicodeStub.server),
        stopStub(clearcutStub.server),
        stopStub(ccpaStub.server),
      ]);
    }
  });

  it("sends writeTrajectoryAcls once per trajectoryId and emits pre/post Clearcut generation telemetry", async () => {
    process.env.TUXEVIL_ROTATOR_AGY_TELEMETRY = "on";
    const clearcutStub = await startStub(() => ({ body: "" }));
    const ccpaStub = await startStub((req) => {
      if (req.url === "/v1internal:writeTrajectoryAcls") {
        return { body: "{}" };
      }
      return {
        headers: { "Content-Type": "text/event-stream" },
        body: 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]}}]}}\n\n',
      };
    });

    (ANTIGRAVITY_ENDPOINTS as unknown as string[]).splice(0, ANTIGRAVITY_ENDPOINTS.length, ccpaStub.url);
    CLEARCUT_LOG_ENDPOINTS.splice(0, CLEARCUT_LOG_ENDPOINTS.length, `${clearcutStub.url}/log`);

    try {
      const accountA = makeAccount("a@gmail.com");
      accountA.agySession = {
        credentialGeneration: getCredentialGeneration(accountA, "google-antigravity"),
        checkedAt: Date.now(),
        regionCode: "CO",
      };
      const accountB = makeAccount("b@gmail.com");
      accountB.agySession = {
        credentialGeneration: getCredentialGeneration(accountB, "google-antigravity"),
        checkedAt: Date.now(),
        regionCode: "CO",
      };

      const turn1 = {
        project: "aicode-consumers",
        model: "gemini-4-neon-high",
        request: { sessionId: "conv-seed-1", contents: [{ role: "user", parts: [{ text: "step 1" }] }] },
      };
      const turn2 = {
        project: "aicode-consumers",
        model: "gemini-4-neon-high",
        request: {
          sessionId: "conv-seed-1",
          contents: [
            { role: "user", parts: [{ text: "step 1" }] },
            { role: "model", parts: [{ text: "ok" }] },
            { role: "user", parts: [{ text: "step 2" }] },
          ],
        },
      };

      const res1 = await forwardRequest(accountA, structuredClone(turn1), {}, undefined, { apiRetry: false });
      await res1.response.text();
      const res2 = await forwardRequest(accountA, structuredClone(turn2), {}, undefined, { apiRetry: false });
      await res2.response.text();
      // Switching to account B creates a new trajectoryId -> writes ACLs again.
      const res3 = await forwardRequest(accountB, structuredClone(turn1), {}, undefined, { apiRetry: false });
      await res3.response.text();

      const aclCalls = ccpaStub.captures.filter((c) => c.url === "/v1internal:writeTrajectoryAcls");
      const genCalls = ccpaStub.captures.filter((c) => c.url === "/v1internal:streamGenerateContent?alt=sse");
      assert.equal(genCalls.length, 3);
      assert.equal(aclCalls.length, 2, "writeTrajectoryAcls must run once per new trajectoryId");

      const gen1Body = JSON.parse(genCalls[0].body.toString()) as { request: { labels: Record<string, string> } };
      const gen2Body = JSON.parse(genCalls[1].body.toString()) as { request: { labels: Record<string, string> } };
      const gen3Body = JSON.parse(genCalls[2].body.toString()) as { request: { labels: Record<string, string> } };
      assert.equal(JSON.parse(aclCalls[0].body.toString()).trajectoryId, gen1Body.request.labels.trajectory_id);
      assert.equal(gen2Body.request.labels.trajectory_id, gen1Body.request.labels.trajectory_id);
      assert.equal(JSON.parse(aclCalls[1].body.toString()).trajectoryId, gen3Body.request.labels.trajectory_id);
      assert.notEqual(gen3Body.request.labels.trajectory_id, gen1Body.request.labels.trajectory_id);

      // ACL call always precedes the first generation call on the wire.
      assert.equal(ccpaStub.captures[0].url, "/v1internal:writeTrajectoryAcls");
      assert.equal(ccpaStub.captures[1].url, "/v1internal:streamGenerateContent?alt=sse");
      assert.equal(ccpaStub.captures[2].url, "/v1internal:streamGenerateContent?alt=sse");
      assert.equal(ccpaStub.captures[3].url, "/v1internal:writeTrajectoryAcls");

      // Wait briefly for fire-and-forget Clearcut pre/post batches and their 2992 follow-ups.
      const deadline = Date.now() + 2000;
      while (clearcutStub.captures.length < 12 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const logs2747 = clearcutStub.captures.filter((c) => {
        const buf = c.headers["content-encoding"] === "gzip" ? gunzipSync(c.body) : c.body;
        return decodeProtoFields(buf).find((f) => f.field === 2)?.val === 2747n;
      });
      const logs2992 = clearcutStub.captures.filter((c) => {
        const buf = c.headers["content-encoding"] === "gzip" ? gunzipSync(c.body) : c.body;
        return decodeProtoFields(buf).find((f) => f.field === 2)?.val === 2992n;
      });
      assert.equal(logs2747.length, 6, "3 pre-gen + 3 post-gen Clearcut 2747 batches");
      assert.equal(logs2992.length, 6, "1 Clearcut 2992 QOS report per 2747 upload");
    } finally {
      await Promise.all([stopStub(clearcutStub.server), stopStub(ccpaStub.server)]);
    }
  });

  it("bootstraps an uninitialized account session before inference in live proxy mode", async () => {
    process.env.TUXEVIL_ROTATOR_AGY_TELEMETRY = "off";
    const seenUrls: string[] = [];
    const userinfoStub = await startStub((req) => {
      seenUrls.push(`userinfo:${req.url}`);
      return { body: JSON.stringify({ id: "u-1", email: "preflight@gmail.com" }) };
    });
    const ccpaStub = await startStub((req) => {
      seenUrls.push(`ccpa:${req.url}`);
      if (req.url === "/v1internal:loadCodeAssist") {
        return { body: JSON.stringify({ cloudaicompanionProject: "aicode-consumers", paidTier: { id: "g1-pro-tier" } }) };
      }
      if (req.url === "/v1internal:fetchAvailableModels") {
        return { body: JSON.stringify({ models: { "gemini-4-neon-high": { quotaInfo: { remainingFraction: 1 } } } }) };
      }
      if (req.url === "/v1internal:retrieveUserQuotaSummary") {
        return { body: JSON.stringify({ groups: [] }) };
      }
      if (req.url === "/v1internal:listExperiments") {
        return { body: JSON.stringify({ flags: [{ name: "shadow-call-aicode-mendel", boolValue: false }] }) };
      }
      if (req.url?.includes("streamGenerateContent")) {
        return {
          headers: { "Content-Type": "text/event-stream" },
          body: 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]}}]}}\n\n',
        };
      }
      return { body: "{}" };
    });

    (ANTIGRAVITY_ENDPOINTS as unknown as string[]).splice(0, ANTIGRAVITY_ENDPOINTS.length, ccpaStub.url);
    GOOGLE_USERINFO_ENDPOINTS.splice(0, GOOGLE_USERINFO_ENDPOINTS.length, `${userinfoStub.url}/oauth2/v2/userinfo`);

    const rotator = new AccountRotator({
      proxyPort: 0,
      requestsPerRotation: 10,
      rotateOnQuotaDrop: 0,
      quotaPollIntervalMs: 300_000,
      accounts: [
        {
          email: "preflight@gmail.com",
          provider: "google-antigravity",
          refreshToken: "rt-preflight",
          projectId: "aicode-consumers",
          tier: "pro",
        },
      ],
    }) as any;
    const acc = rotator.accounts[0] as AccountRuntime;
    acc.accessToken = "ya29.preflight";
    acc.tokenExpires = Date.now() + 3_600_000;
    rotator.ensureValidTokenForProvider = async () => {};
    setAntigravityModelsForTest(["gemini-4-neon-high"], [getAccountIdentity(acc)]);
    // Keep polling active (only cancel timers so background schedule doesn't race the test).
    if (rotator.quotaInitialPollTimer) clearTimeout(rotator.quotaInitialPollTimer);
    if (rotator.quotaPollTimer) clearTimeout(rotator.quotaPollTimer);

    const proxy = startProxy(rotator, 0, "127.0.0.1");
    await new Promise<void>((resolve) => proxy.once("listening", resolve));
    const port = (proxy.address() as AddressInfo).port;

    try {
      const firstResp = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-neon-high",
          stream: false,
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      assert.equal(firstResp.status, 200);
      assert.deepEqual(seenUrls, [
        "userinfo:/oauth2/v2/userinfo",
        "ccpa:/v1internal:loadCodeAssist",
        "ccpa:/v1internal:fetchAvailableModels",
        "ccpa:/v1internal:retrieveUserQuotaSummary",
        "ccpa:/v1internal:fetchAdminControls",
        "ccpa:/v1internal:fetchUserInfo",
        "ccpa:/v1internal:listExperiments",
        "ccpa:/v1internal:writeTrajectoryAcls",
        "ccpa:/v1internal:streamGenerateContent?alt=sse",
      ]);
    } finally {
      rotator.stopQuotaPolling();
      stopVersionChecker();
      stopNotificationPoller();
      proxy.closeAllConnections?.();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await Promise.all([stopStub(userinfoStub.server), stopStub(ccpaStub.server)]);
    }
  });

  it("respects telemetry opt-out flags from fetchAdminControls, fetchUserInfo, and listExperiments", async () => {
    process.env.TUXEVIL_ROTATOR_AGY_TELEMETRY = "on";
    const clearcutStub = await startStub(() => ({ body: "" }));
    CLEARCUT_LOG_ENDPOINTS.splice(0, CLEARCUT_LOG_ENDPOINTS.length, `${clearcutStub.url}/log`);

    const accAdminOff = makeAccount("admin-off@gmail.com");
    accAdminOff.agySession = {
      credentialGeneration: getCredentialGeneration(accAdminOff, "google-antigravity"),
      checkedAt: Date.now(),
      disableTelemetry: true,
    };
    const accUserOff = makeAccount("user-off@gmail.com");
    accUserOff.agySession = {
      credentialGeneration: getCredentialGeneration(accUserOff, "google-antigravity"),
      checkedAt: Date.now(),
      userSettings: { telemetryEnabled: false },
    };
    const accExpOff = makeAccount("exp-off@gmail.com");
    accExpOff.aicodeEligibility = {
      credentialGeneration: getCredentialGeneration(accExpOff, "google-antigravity"),
      checkedAt: Date.now(),
      personalConsumer: true,
      useAicodeMendel: true,
      enforceTelemetryDisabled: true,
    };

    try {
      await emitAgyStartupTelemetryOnce(accAdminOff);
      await emitAgyStartupTelemetryOnce(accUserOff);
      await emitAgyStartupTelemetryOnce(accExpOff);
      assert.equal(clearcutStub.captures.length, 0);
    } finally {
      await stopStub(clearcutStub.server);
    }
  });
});
