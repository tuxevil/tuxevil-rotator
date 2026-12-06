import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { getAccountIdentity, getCredentialGeneration } from "../../account-identity.js";
import { rotatorEnv } from "../../env.js";
import { fetchWithRetry, type RequestInitWithDispatcher } from "../../fetch-with-retry.js";
import {
  AGY_CLI_VERSION,
  ANTIGRAVITY_ARCH,
  ANTIGRAVITY_ENDPOINTS,
  ANTIGRAVITY_OS_TYPE,
  CLEARCUT_LOG_ENDPOINTS,
  CLEARCUT_USER_AGENT,
  type AccountRuntime,
} from "../../types.js";
import { DEFAULT_PROVIDER } from "../credential-helpers.js";
import { getAccountProxyDispatcher } from "../proxy-dispatcher.js";

const CLEARCUT_CLIENT_TYPE = 16;
const CLEARCUT_LOG_SOURCE_ANTIGRAVITY = 2747;
const CLEARCUT_LOG_SOURCE_GO_TELEMETRY = 2992;
const CLEARCUT_GZIP_MIN_BYTES = 512;
const CLEARCUT_UPLOAD_TIMEOUT_MS = 5_000;

const processLoggerId = (() => {
  const bytes = randomBytes(8);
  bytes[0] &= 0x7f;
  return BigInt(`0x${bytes.toString("hex")}`);
})();

let telemetrySeq = 0;

export function isLoopbackUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const { hostname } = new URL(raw);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

export function resolveClearcutUrl(): string {
  const override = rotatorEnv("CLEARCUT_URL")?.trim();
  return override || CLEARCUT_LOG_ENDPOINTS[0] || "https://play.googleapis.com/log";
}

export function isAgyTelemetryEnabled(account: AccountRuntime): boolean {
  const envFlag = rotatorEnv("AGY_TELEMETRY")?.trim().toLowerCase();
  if (envFlag === "off" || envFlag === "false" || envFlag === "0") {
    return false;
  }
  if (!account.accessToken) return false;

  const targetUrl = resolveClearcutUrl();
  if (isLoopbackUrl(ANTIGRAVITY_ENDPOINTS[0]) && !isLoopbackUrl(targetUrl)) {
    return false;
  }

  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const elig =
    account.aicodeEligibility?.credentialGeneration === gen
      ? account.aicodeEligibility
      : undefined;
  if (elig?.enforceTelemetryDisabled === true) return false;

  const session =
    account.agySession?.credentialGeneration === gen
      ? account.agySession
      : undefined;
  if (session?.disableTelemetry === true) return false;
  if (session?.userSettings?.telemetryEnabled === false) return false;
  if (session?.userSettings?.userDataCollectionForceDisabled === true) return false;

  return true;
}

// ── Minimal Protobuf Wire Encoder ────────────────────────────────────

export function encodeVarint(value: number | bigint): Buffer {
  let n = BigInt.asUintN(64, typeof value === "bigint" ? value : BigInt(Math.trunc(value)));
  const bytes: number[] = [];
  while (n >= 0x80n) {
    bytes.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function pbTag(field: number, wireType: number): Buffer {
  return encodeVarint((field << 3) | wireType);
}

export function pbVarint(field: number, value: number | bigint): Buffer {
  return Buffer.concat([pbTag(field, 0), encodeVarint(value)]);
}

export function pbBool(field: number, value: boolean): Buffer {
  return pbVarint(field, value ? 1 : 0);
}

export function pbBytes(field: number, value: Buffer): Buffer {
  return Buffer.concat([pbTag(field, 2), encodeVarint(value.length), value]);
}

export function pbString(field: number, value: string): Buffer {
  return pbBytes(field, Buffer.from(value, "utf8"));
}

export function pbMessage(field: number, parts: readonly Buffer[]): Buffer {
  return pbBytes(field, Buffer.concat(parts));
}

function encodeTimestamp(ms: number): Buffer {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.max(0, Math.round(ms - sec * 1000)) * 1_000_000;
  const parts = [pbVarint(1, sec)];
  if (nanos > 0) parts.push(pbVarint(2, nanos));
  return Buffer.concat(parts);
}

// ── Jetski Telemetry Extension & Clearcut Payloads ───────────────────

export interface ClearcutTelemetryContext {
  userTierId?: string | null;
  regionCode?: string | null;
}

function buildJetskiExtension(
  ctx: ClearcutTelemetryContext,
  payloadField: number,
  payloadBytes: Buffer,
): Buffer {
  return Buffer.concat([
    pbString(16, "antigravity"),
    pbString(17, AGY_CLI_VERSION),
    pbString(18, ANTIGRAVITY_OS_TYPE),
    pbString(19, ANTIGRAVITY_ARCH),
    pbString(22, ctx.userTierId ?? ""),
    pbBool(24, true),
    pbString(25, ctx.regionCode ?? ""),
    pbString(27, "cli"),
    pbBytes(payloadField, payloadBytes),
  ]);
}

export interface ExtraMetadataItem {
  key: string;
  value: string;
  intValue?: number;
}

export function buildAnalyticsEventExtension(
  ctx: ClearcutTelemetryContext,
  eventType: string,
  extras: readonly ExtraMetadataItem[],
): Buffer {
  const parts: Buffer[] = [pbString(1, eventType)];
  for (const item of extras) {
    const entry: Buffer[] = [pbString(1, item.key), pbString(2, item.value)];
    if (typeof item.intValue === "number" && Number.isFinite(item.intValue)) {
      entry.push(pbVarint(3, item.intValue));
    }
    parts.push(pbMessage(2, entry));
  }
  return buildJetskiExtension(ctx, 6, Buffer.concat(parts));
}

export function buildCortexTrajectoryExtension(
  ctx: ClearcutTelemetryContext,
  params: {
    trajectoryId: string;
    conversationId: string;
    executionId: string;
    createdAtMs: number;
  },
): Buffer {
  const metadata = Buffer.concat([
    pbMessage(2, [encodeTimestamp(params.createdAtMs)]),
    pbString(3, params.executionId),
    pbString(6, params.conversationId),
    pbString(18, "default-cli-project"),
    pbVarint(25, 2),
  ]);
  const trajectory = Buffer.concat([
    pbString(1, params.trajectoryId),
    pbString(2, params.conversationId),
    pbVarint(3, 4),
    pbVarint(4, 17),
    pbMessage(6, [metadata]),
    pbString(7, AGY_CLI_VERSION),
    pbString(8, "antigravity"),
    pbString(9, ANTIGRAVITY_OS_TYPE),
  ]);
  return buildJetskiExtension(ctx, 11, trajectory);
}

export function buildCortexTrajectoryStepExtension(
  ctx: ClearcutTelemetryContext,
  params: {
    trajectoryId: string;
    conversationId: string;
    executionId: string;
    stepIndex: number;
    metadataIndex: number;
    createdAtMs: number;
    kind: "user-input" | "planner-response";
    requestId?: string;
    httpStatus?: number;
  },
): Buffer {
  const isPlanner = params.kind === "planner-response";
  const debugInfoParts: Buffer[] = [pbString(1, params.trajectoryId)];
  if (params.stepIndex > 0) debugInfoParts.push(pbVarint(2, params.stepIndex));
  if (params.metadataIndex > 0) debugInfoParts.push(pbVarint(3, params.metadataIndex));
  debugInfoParts.push(pbString(4, params.conversationId));

  const stepMeta = Buffer.concat([
    pbMessage(1, [encodeTimestamp(params.createdAtMs)]),
    pbVarint(3, isPlanner ? 5 : 4),
    pbMessage(20, debugInfoParts),
    pbString(35, params.executionId),
  ]);

  const stepParts: Buffer[] = [
    pbVarint(1, isPlanner ? 17 : 14),
    pbVarint(4, 3),
    pbMessage(5, [stepMeta]),
  ];

  if (isPlanner) {
    const respInfo = Buffer.concat([
      pbString(6, params.requestId ?? `${params.trajectoryId}-${params.stepIndex}`),
      pbVarint(7, params.httpStatus ?? 200),
      pbString(10, ""),
    ]);
    stepParts.push(pbMessage(24, [pbMessage(3, [respInfo]), pbVarint(5, 1)]));
  } else {
    stepParts.push(pbMessage(19, [pbString(3, ""), pbString(4, "")]));
  }

  const refParts: Buffer[] = [pbString(1, params.trajectoryId)];
  if (params.stepIndex > 0) refParts.push(pbVarint(2, params.stepIndex));
  refParts.push(pbVarint(3, 4));

  const msgParts: Buffer[] = [
    pbMessage(1, stepParts),
    pbMessage(2, refParts),
    pbString(3, params.trajectoryId),
    pbString(4, isPlanner ? "" : params.executionId),
    ...(params.metadataIndex > 0 ? [pbVarint(5, params.metadataIndex)] : []),
    pbString(8, params.conversationId),
  ];

  return buildJetskiExtension(ctx, 12, Buffer.concat(msgParts));
}

export interface ClearcutLogEventInput {
  eventTimeMs: number;
  eventCode?: number;
  sourceExtension: Buffer;
}

export function encodeLogRequest(
  logSource: number,
  requestTimeMs: number,
  events: readonly ClearcutLogEventInput[],
): Buffer {
  const clientInfo = pbMessage(1, [pbVarint(1, CLEARCUT_CLIENT_TYPE)]);
  const parts: Buffer[] = [clientInfo, pbVarint(2, logSource)];
  for (const event of events) {
    const evParts: Buffer[] = [
      pbVarint(1, event.eventTimeMs),
      pbBytes(6, event.sourceExtension),
    ];
    if (event.eventCode !== undefined) {
      evParts.push(pbVarint(11, event.eventCode));
    }
    parts.push(pbMessage(3, evParts));
  }
  parts.push(pbVarint(4, requestTimeMs));
  return Buffer.concat(parts);
}

export function encodeClearcutGoClientTelemetry(params: {
  seq: number;
  windowStartMs: number;
  windowEndMs: number;
  eventsAttempted: number;
  httpStatus: number;
  eventsUploaded: number;
  payloadSizeBytes: number;
  httpRequestContentBytes: number;
  uploadSuccess: boolean;
}): Buffer {
  const upload = Buffer.concat([
    pbVarint(10, params.windowStartMs),
    pbVarint(11, params.eventsAttempted),
    pbVarint(12, params.httpStatus),
    pbVarint(13, params.eventsUploaded),
    pbVarint(18, params.eventsUploaded),
    pbVarint(19, params.windowEndMs),
    pbVarint(20, params.payloadSizeBytes),
    pbVarint(21, params.httpRequestContentBytes),
    pbVarint(22, params.uploadSuccess ? 1 : 2),
    pbBool(24, true),
  ]);
  const win = Buffer.concat([
    pbVarint(10, processLoggerId),
    pbVarint(11, params.seq),
    pbVarint(12, CLEARCUT_LOG_SOURCE_ANTIGRAVITY),
    pbVarint(13, params.windowStartMs),
    pbVarint(14, params.windowEndMs),
    pbVarint(15, params.eventsAttempted),
    pbMessage(16, [upload]),
    pbBool(17, true),
  ]);
  const telemetry = pbMessage(10, [win]);
  return encodeLogRequest(CLEARCUT_LOG_SOURCE_GO_TELEMETRY, params.windowEndMs, [
    {
      eventTimeMs: params.windowEndMs,
      sourceExtension: telemetry,
    },
  ]);
}

// ── Context & Upload Helpers ─────────────────────────────────────────

function buildTelemetryContext(account: AccountRuntime): ClearcutTelemetryContext {
  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const elig =
    account.aicodeEligibility?.credentialGeneration === gen
      ? account.aicodeEligibility
      : undefined;
  const session =
    account.agySession?.credentialGeneration === gen
      ? account.agySession
      : undefined;
  return {
    userTierId: elig?.userTierId ?? null,
    regionCode: session?.regionCode ?? null,
  };
}

function shouldGzipClearcut(account: AccountRuntime, payloadSize: number): boolean {
  if (payloadSize < CLEARCUT_GZIP_MIN_BYTES) return false;
  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const elig =
    account.aicodeEligibility?.credentialGeneration === gen
      ? account.aicodeEligibility
      : undefined;
  return elig?.enableClearcutUploadGzip !== false;
}

async function postClearcutPayload(
  account: AccountRuntime,
  payload: Buffer,
  useGzip: boolean,
): Promise<{ status: number; wireBytes: number; ok: boolean } | null> {
  if (!account.accessToken) return null;
  const url = resolveClearcutUrl();
  const body = useGzip ? gzipSync(payload) : payload;
  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    Authorization: `Bearer ${account.accessToken}`,
    "Accept-Encoding": "gzip",
    "User-Agent": CLEARCUT_USER_AGENT,
  };
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }

  try {
    const response = await fetchWithRetry(url, {
      method: "POST",
      headers,
      body,
      timeoutMs: CLEARCUT_UPLOAD_TIMEOUT_MS,
      retries: 0,
      dispatcher: getAccountProxyDispatcher(account, DEFAULT_PROVIDER),
    } as RequestInitWithDispatcher);
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, wireBytes: body.length, ok: response.ok };
  } catch {
    return null;
  }
}

export async function emitClearcutAntigravityBatch(
  account: AccountRuntime,
  events: readonly ClearcutLogEventInput[],
): Promise<void> {
  if (!isAgyTelemetryEnabled(account) || events.length === 0) return;

  const startMs = Date.now();
  const raw = encodeLogRequest(CLEARCUT_LOG_SOURCE_ANTIGRAVITY, startMs, events);
  const res = await postClearcutPayload(account, raw, shouldGzipClearcut(account, raw.length));
  if (!res) return;

  const endMs = Date.now();
  const seq = telemetrySeq++;
  const qosPayload = encodeClearcutGoClientTelemetry({
    seq,
    windowStartMs: startMs,
    windowEndMs: endMs,
    eventsAttempted: events.length,
    httpStatus: res.status,
    eventsUploaded: res.ok ? events.length : 0,
    payloadSizeBytes: raw.length,
    httpRequestContentBytes: res.wireBytes,
    uploadSuccess: res.ok,
  });
  await postClearcutPayload(account, qosPayload, false);
}

const startupSentGenerations = new Set<string>();

export async function emitAgyStartupTelemetryOnce(account: AccountRuntime): Promise<void> {
  if (!isAgyTelemetryEnabled(account)) return;
  const gen = getCredentialGeneration(account, DEFAULT_PROVIDER);
  const key = `${getAccountIdentity(account)}:${gen}`;
  if (startupSentGenerations.has(key) || account.agySession?.startupTelemetrySent) {
    return;
  }
  startupSentGenerations.add(key);
  if (account.agySession && account.agySession.credentialGeneration === gen) {
    account.agySession.startupTelemetrySent = true;
  }

  const now = Date.now();
  const ctx = buildTelemetryContext(account);
  const commonExtras: ExtraMetadataItem[] = [
    { key: "ideName", value: "antigravity" },
    { key: "ideVersion", value: AGY_CLI_VERSION },
    { key: "os", value: ANTIGRAVITY_OS_TYPE },
    { key: "subclientType", value: "cli" },
    { key: "environmentType", value: "" },
    { key: "machineId", value: "" },
  ];

  await emitClearcutAntigravityBatch(account, [
    {
      eventTimeMs: now,
      eventCode: 5,
      sourceExtension: buildAnalyticsEventExtension(ctx, "LS_BINARY_STARTUP", [
        ...commonExtras,
        { key: "durationMs", value: "88", intValue: 88 },
      ]),
    },
    {
      eventTimeMs: now,
      eventCode: 5,
      sourceExtension: buildAnalyticsEventExtension(ctx, "startup_completed", [
        ...commonExtras,
        { key: "surface", value: "cli" },
        { key: "executionMode", value: "headless" },
        { key: "duration_ms", value: "95", intValue: 95 },
      ]),
    },
  ]);
}

export function emitAgyGenerationStartTelemetry(
  account: AccountRuntime,
  params: {
    conversationId: string;
    trajectoryId: string;
    executionId: string;
    createdAtMs: number;
    step: number;
    isNewTrajectory: boolean;
    model: string;
  },
): void {
  if (!isAgyTelemetryEnabled(account)) return;
  const now = Date.now();
  const ctx = buildTelemetryContext(account);
  const commonExtras: ExtraMetadataItem[] = [
    { key: "ideVersion", value: AGY_CLI_VERSION },
    { key: "os", value: ANTIGRAVITY_OS_TYPE },
    { key: "ideName", value: "antigravity" },
    { key: "machineId", value: "" },
    { key: "subclientType", value: "cli" },
    { key: "environmentType", value: "" },
  ];

  const events: ClearcutLogEventInput[] = [
    {
      eventTimeMs: now,
      eventCode: 5,
      sourceExtension: buildAnalyticsEventExtension(ctx, "CASCADE_MESSAGE_SENT", [
        ...commonExtras,
        { key: "surface", value: "cli" },
        { key: "conversationId", value: params.conversationId },
        { key: "model", value: params.model },
        { key: "model_name", value: params.model },
        { key: "executionMode", value: "headless" },
      ]),
    },
  ];

  if (params.isNewTrajectory) {
    events.push({
      eventTimeMs: now,
      eventCode: 10,
      sourceExtension: buildCortexTrajectoryExtension(ctx, {
        trajectoryId: params.trajectoryId,
        conversationId: params.conversationId,
        executionId: params.executionId,
        createdAtMs: params.createdAtMs,
      }),
    });
  }

  events.push({
    eventTimeMs: now,
    eventCode: 5,
    sourceExtension: buildAnalyticsEventExtension(ctx, "SEND_USER_CASCADE_MESSAGE_LATENCY", [
      ...commonExtras,
      { key: "trajectory_id", value: params.trajectoryId },
      { key: "cascade_id", value: params.conversationId },
      { key: "status", value: "OK" },
      { key: "blocking", value: "false" },
      { key: "message_origin", value: "AGENT_MESSAGE_ORIGIN_UNSPECIFIED" },
      { key: "cascade_send_latency_ms", value: "1", intValue: 1 },
      { key: "total_latency_ms", value: "2", intValue: 2 },
    ]),
  });

  const userStepIdx = (params.step - 1) * 2;
  events.push({
    eventTimeMs: now,
    eventCode: 11,
    sourceExtension: buildCortexTrajectoryStepExtension(ctx, {
      trajectoryId: params.trajectoryId,
      conversationId: params.conversationId,
      executionId: params.executionId,
      stepIndex: userStepIdx,
      metadataIndex: userStepIdx,
      createdAtMs: now,
      kind: "user-input",
    }),
  });

  void emitClearcutAntigravityBatch(account, events);
}

export function emitAgyGenerationResultTelemetry(
  account: AccountRuntime,
  params: {
    conversationId: string;
    trajectoryId: string;
    executionId: string;
    step: number;
    httpStatus: number;
  },
): void {
  if (!isAgyTelemetryEnabled(account)) return;
  const now = Date.now();
  const ctx = buildTelemetryContext(account);
  const plannerStepIdx = (params.step - 1) * 2 + 1;
  void emitClearcutAntigravityBatch(account, [
    {
      eventTimeMs: now,
      eventCode: 11,
      sourceExtension: buildCortexTrajectoryStepExtension(ctx, {
        trajectoryId: params.trajectoryId,
        conversationId: params.conversationId,
        executionId: params.executionId,
        stepIndex: plannerStepIdx,
        metadataIndex: params.step,
        createdAtMs: now,
        kind: "planner-response",
        requestId: `${params.trajectoryId}-${params.step}`,
        httpStatus: params.httpStatus,
      }),
    },
  ]);
}

export function resetClearcutTelemetryStateForTest(): void {
  startupSentGenerations.clear();
  telemetrySeq = 0;
}
