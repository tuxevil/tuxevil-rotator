// Dynamic Google Antigravity model availability discovered during quota polling.

import {
  getStaticModelSpec,
  type ModelSpec,
} from "../../compat/model-specs.js";
import {
  IMAGE_QUOTA_POOL_KEY,
  QUOTA_MODEL_KEYS,
  isImageGenerationModel,
  type GoogleQuotaResponse,
  type PersistedDynamicModelOwnership,
  type PersistedDynamicModelSnapshots,
} from "../../types.js";

export interface DynamicModelEntry {
  id: string;
  family: string;
  ctx: number;
  quotaPool: string;
  multimodal: boolean;
  tools: boolean;
  maxOutputTokens: number;
  thinkingBudget: number;
  minThinkingBudget?: number;
  thinkingLevel?: string | number;
  isThinking: boolean;
  isTiered: boolean;
  displayName?: string;
}

const THINKING_LEVEL_NAMES: Record<number, string> = {
  1: "LOW",
  2: "MEDIUM",
  3: "HIGH",
  4: "MINIMAL",
  5: "EXTRA_HIGH",
  6: "MAX",
  7: "XHIGH",
};

function normalizeThinkingLevel(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) {
    if (value <= 0) return undefined;
    return THINKING_LEVEL_NAMES[value] ?? value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toUpperCase();
    if (!trimmed || trimmed === "THINKING_LEVEL_UNSPECIFIED" || trimmed === "0") {
      return undefined;
    }
    if (/^\d+$/.test(trimmed)) {
      return normalizeThinkingLevel(Number.parseInt(trimmed, 10));
    }
    return trimmed;
  }
  return undefined;
}

const DEFAULT_ACCOUNT_KEY = "__default__";
const RESERVED_QUOTA_MODEL_IDS = new Set(
  Object.values(QUOTA_MODEL_KEYS).map(({ key }) => key.toLowerCase()),
);

type GoogleModelInfo = GoogleQuotaResponse["models"][string];
type ActiveAccount = string | { id: string; generation: string };
type PersistedOwnershipAccount = {
  id: string;
  credentialGenerationFingerprint: string;
};
interface ActiveAccountGeneration {
  credentialGeneration: string | null;
  epoch: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeModelId(value: string): boolean {
  const lower = value.toLowerCase();
  return value.length <= 256 &&
    /^[a-z0-9][a-z0-9._:/-]*$/i.test(value) &&
    lower !== "__proto__" &&
    lower !== "prototype" &&
    lower !== "constructor";
}

function isDiscoverableModelId(value: string): boolean {
  const id = value.trim();
  const lower = id.toLowerCase();
  return isSafeModelId(id) &&
    !RESERVED_QUOTA_MODEL_IDS.has(lower) &&
    !lower.startsWith("chat_") &&
    !lower.startsWith("tab_");
}

/** Validate and sanitize the untrusted runtime catalog response. */
export function parseGoogleQuotaResponse(
  value: unknown,
): GoogleQuotaResponse | null {
  if (!isRecord(value) || !isRecord(value.models)) return null;

  const models = Object.create(null) as GoogleQuotaResponse["models"];
  let rawEntryCount = 0;
  let validEntryCount = 0;
  for (const [rawId, rawInfo] of Object.entries(value.models)) {
    rawEntryCount++;
    const id = rawId.trim();
    if (!isSafeModelId(id) || !isRecord(rawInfo)) continue;
    validEntryCount++;

    const info: GoogleModelInfo = {};
    if (typeof rawInfo.displayName === "string" && rawInfo.displayName.trim()) {
      info.displayName = rawInfo.displayName.trim();
    }
    for (const field of ["maxTokens", "maxOutputTokens"] as const) {
      const candidate = rawInfo[field];
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
        info[field] = candidate;
      }
    }
    if (
      typeof rawInfo.thinkingBudget === "number" &&
      Number.isFinite(rawInfo.thinkingBudget) &&
      (rawInfo.thinkingBudget === -1 || rawInfo.thinkingBudget >= 0)
    ) {
      info.thinkingBudget = rawInfo.thinkingBudget;
    }
    if (
      typeof rawInfo.minThinkingBudget === "number" &&
      Number.isFinite(rawInfo.minThinkingBudget) &&
      rawInfo.minThinkingBudget >= 0
    ) {
      info.minThinkingBudget = rawInfo.minThinkingBudget;
    }
    if (
      (typeof rawInfo.thinkingLevel === "number" &&
        Number.isInteger(rawInfo.thinkingLevel) &&
        rawInfo.thinkingLevel >= 0) ||
      (typeof rawInfo.thinkingLevel === "string" && rawInfo.thinkingLevel.trim())
    ) {
      info.thinkingLevel = typeof rawInfo.thinkingLevel === "string"
        ? rawInfo.thinkingLevel.trim()
        : rawInfo.thinkingLevel;
    }
    for (
      const field of [
        "supportsThinking",
        "supportsAdaptiveThinking",
        "supportsImages",
        "supportsVideo",
      ] as const
    ) {
      if (typeof rawInfo[field] === "boolean") info[field] = rawInfo[field];
    }
    if (isRecord(rawInfo.quotaInfo)) {
      const quotaInfo: NonNullable<GoogleModelInfo["quotaInfo"]> = {};
      const remaining = rawInfo.quotaInfo.remainingFraction;
      if (
        typeof remaining === "number" &&
        Number.isFinite(remaining) &&
        remaining >= 0 &&
        remaining <= 1
      ) {
        quotaInfo.remainingFraction = remaining;
      }
      const resetTime = rawInfo.quotaInfo.resetTime;
      if (typeof resetTime === "string" && resetTime.trim()) {
        quotaInfo.resetTime = resetTime;
      }
      if (Object.keys(quotaInfo).length > 0) info.quotaInfo = quotaInfo;
    }
    models[id] = info;
  }

  // An explicitly empty catalog is a valid snapshot. A non-empty catalog
  // containing no usable entries is ambiguous, so retain the last good one.
  if (rawEntryCount > 0 && validEntryCount === 0) return null;

  const parsed: GoogleQuotaResponse = { models };
  if (
    typeof value.defaultAgentModelId === "string" &&
    isSafeModelId(value.defaultAgentModelId.trim())
  ) {
    parsed.defaultAgentModelId = value.defaultAgentModelId.trim();
  }
  if (isRecord(value.tieredModelIds)) {
    const tieredModelIds = Object.create(null) as Record<string, string[]>;
    for (const [tier, rawIds] of Object.entries(value.tieredModelIds)) {
      if (!Array.isArray(rawIds)) continue;
      const ids = rawIds
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter(isSafeModelId);
      if (ids.length > 0) tieredModelIds[tier] = ids;
    }
    if (Object.keys(tieredModelIds).length > 0) {
      parsed.tieredModelIds = tieredModelIds;
    }
  }
  return parsed;
}

function accountKey(value: string): string {
  return value.trim();
}

function familyDefaults(
  family: string,
): Pick<
  DynamicModelEntry,
  "ctx" | "multimodal" | "tools" | "maxOutputTokens" | "thinkingBudget" | "isThinking"
> {
  if (family === "gpt-oss") {
    return {
      ctx: 131_072,
      multimodal: false,
      tools: true,
      maxOutputTokens: 32_768,
      thinkingBudget: 8_192,
      isThinking: true,
    };
  }
  if (family.includes("claude")) {
    return {
      ctx: 1_000_000,
      multimodal: true,
      tools: true,
      maxOutputTokens: 64_000,
      thinkingBudget: -1,
      isThinking: true,
    };
  }
  if (family.includes("gemini")) {
    return {
      ctx: 1_000_000,
      multimodal: true,
      tools: true,
      maxOutputTokens: 65_536,
      thinkingBudget: 24_576,
      isThinking: true,
    };
  }
  return {
    ctx: 128_000,
    multimodal: false,
    tools: true,
    maxOutputTokens: 65_536,
    thinkingBudget: 24_576,
    isThinking: false,
  };
}

export class DynamicModelRegistry {
  private static instance: DynamicModelRegistry | null = null;
  private accountModels = new Map<string, Map<string, DynamicModelEntry>>();
  private snapshotTimes = new Map<string, number>();
  private defaultAgentModelIds = new Map<string, string>();
  private discoveredModels = new Map<
    string,
    Pick<DynamicModelEntry, "id" | "quotaPool">
  >();
  private accountModelOwnership = new Map<string, Set<string>>();
  private ownershipScopedModels = new Set<string>();
  private activeAccountGenerations: Map<
    string,
    ActiveAccountGeneration
  > | null = null;
  private nextAccountEpoch = 0;
  snapshotRevision = 0;

  static getInstance(): DynamicModelRegistry {
    DynamicModelRegistry.instance ??= new DynamicModelRegistry();
    return DynamicModelRegistry.instance;
  }

  /** Reset dynamic account state (primarily for tests). */
  reset(): void {
    this.accountModels.clear();
    this.snapshotTimes.clear();
    this.defaultAgentModelIds.clear();
    this.discoveredModels.clear();
    this.accountModelOwnership.clear();
    this.ownershipScopedModels.clear();
    this.activeAccountGenerations = null;
    this.nextAccountEpoch = 0;
  }

  /** Derive the model family and quota pool from a model ID string. */
  static inferFamilyAndPool(modelId: string): { family: string; quotaPool: string } {
    const lower = modelId.toLowerCase();
    if (lower.includes("claude") || lower.includes("sonnet") || lower.includes("opus")) {
      const match = lower.match(/(claude-[a-z0-9.-]+)/);
      return { family: match?.[1] ?? "claude", quotaPool: "claude" };
    }
    if (lower.includes("gpt-oss")) {
      return { family: "gpt-oss", quotaPool: "claude" };
    }
    if (lower.includes("gemini")) {
      const match = lower.match(/(gemini-[0-9.]+-?[a-z]*)/);
      return {
        family: match?.[1] ?? "gemini",
        // Image models (Nano Banana, *-image) have their own quota pool so
        // their weekly exhaustion cannot drain the Gemini text pool.
        quotaPool: isImageGenerationModel(lower) ? IMAGE_QUOTA_POOL_KEY : "gemini",
      };
    }
    return {
      family: lower,
      quotaPool: isImageGenerationModel(lower) ? IMAGE_QUOTA_POOL_KEY : "gemini",
    };
  }

  /** Replace one account's advertised models with its latest successful response. */
  updateFromEndpointResponse(
    value: unknown,
    accountId = DEFAULT_ACCOUNT_KEY,
    credentialGeneration?: string,
    accountEpoch?: number,
    poolOverrides?: ReadonlyMap<string, string>,
  ): number {
    const data = parseGoogleQuotaResponse(value);
    if (!data) return 0;

    const key = accountKey(accountId);
    if (
      !this.isAccountGenerationActive(
        key,
        credentialGeneration,
        accountEpoch,
      )
    ) return 0;
    const previous = this.accountModels.get(key);
    const knownBefore = new Set(this.getAllModels().map((model) => model.id.toLowerCase()));
    const next = new Map<string, DynamicModelEntry>();
    const tieredIds = new Set(
      Object.values(data.tieredModelIds ?? {}).flat().map((id) => id.trim().toLowerCase()),
    );
    let newModelsCount = 0;

    for (const [rawId, info] of Object.entries(data.models)) {
      const normalizedId = rawId.trim();
      const lowerId = normalizedId.toLowerCase();
      if (!isDiscoverableModelId(normalizedId)) continue;

      const { family, quotaPool: inferredPool } = DynamicModelRegistry.inferFamilyAndPool(normalizedId);
      const overridePool = poolOverrides?.get(lowerId);
      const quotaPool =
        overridePool &&
        overridePool !== "__proto__" &&
        overridePool !== "constructor" &&
        overridePool !== "prototype" &&
        /^[a-z0-9][a-z0-9._:-]{0,63}$/.test(overridePool)
          ? overridePool
          : inferredPool;
      const familySpec = familyDefaults(family);
      const staticSpec = getStaticModelSpec(normalizedId);
      const defaults = previous?.get(lowerId) ?? {
        ...familySpec,
        ...(staticSpec
          ? {
              ctx: staticSpec.contextWindow ?? familySpec.ctx,
              maxOutputTokens: staticSpec.maxOutputTokens,
              thinkingBudget: staticSpec.thinkingBudget,
              minThinkingBudget: staticSpec.minThinkingBudget,
              ...(staticSpec.thinkingLevel !== undefined
                ? { thinkingLevel: staticSpec.thinkingLevel }
                : {}),
              isThinking: staticSpec.isThinking,
            }
          : {}),
      };
      const isTiered = lowerId.includes("-tiered") || tieredIds.has(lowerId);
      const hasThinkingBudget = typeof info.thinkingBudget === "number";
      const thinkingLevel =
        info.thinkingLevel !== undefined
          ? normalizeThinkingLevel(info.thinkingLevel)
          : hasThinkingBudget || info.supportsAdaptiveThinking === true
            ? undefined
            : defaults.thinkingLevel;
      const thinkingBudget = hasThinkingBudget
        ? info.thinkingBudget!
        : isTiered || thinkingLevel !== undefined || info.supportsAdaptiveThinking === true
          ? -1
          : defaults.thinkingBudget;
      const isThinking = typeof info.supportsThinking === "boolean"
        ? info.supportsThinking
        : hasThinkingBudget
          ? thinkingBudget !== 0
          : thinkingLevel !== undefined || info.supportsAdaptiveThinking === true
            ? true
            : defaults.isThinking;
      const hasMultimodalMetadata =
        typeof info.supportsImages === "boolean" || typeof info.supportsVideo === "boolean";

      next.set(lowerId, {
        id: normalizedId,
        family,
        ctx: typeof info.maxTokens === "number" && info.maxTokens > 0
          ? info.maxTokens
          : defaults.ctx,
        quotaPool,
        multimodal: hasMultimodalMetadata
          ? Boolean(info.supportsImages || info.supportsVideo)
          : defaults.multimodal,
        tools: defaults.tools,
        maxOutputTokens:
          typeof info.maxOutputTokens === "number" && info.maxOutputTokens > 0
            ? info.maxOutputTokens
            : defaults.maxOutputTokens,
        thinkingBudget,
        minThinkingBudget:
          typeof info.minThinkingBudget === "number"
            ? info.minThinkingBudget
            : defaults.minThinkingBudget,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        isThinking,
        isTiered,
        displayName: info.displayName ?? previous?.get(lowerId)?.displayName ?? normalizedId,
      });
      this.discoveredModels.set(lowerId, { id: normalizedId, quotaPool });
      this.ownershipScopedModels.add(lowerId);
      if (!knownBefore.has(lowerId)) newModelsCount++;
    }

    const reportedIds = Object.keys(data.models);
    const hasUsableQuotaData = reportedIds.some((id) =>
      Object.keys(data.models[id]?.quotaInfo ?? {}).length > 0,
    );
    if (
      reportedIds.length > 0 &&
      next.size === 0 &&
      !hasUsableQuotaData &&
      reportedIds.every((id) => {
        const lower = id.toLowerCase();
        return RESERVED_QUOTA_MODEL_IDS.has(lower) ||
          lower.startsWith("chat_") ||
          lower.startsWith("tab_");
      })
    ) {
      // Quota-family rows without usable quota values are not a fresh model
      // snapshot. Keep the last model list instead of clearing it on a
      // response whose only model-like key was malformed quota data.
      return 0;
    }

    if (data.defaultAgentModelId) {
      this.defaultAgentModelIds.delete(key);
      this.defaultAgentModelIds.set(key, data.defaultAgentModelId);
    } else {
      this.defaultAgentModelIds.delete(key);
    }

    this.snapshotRevision++;
    this.snapshotTimes.set(key, Date.now());
    this.accountModels.set(key, next);
    this.accountModelOwnership.set(key, new Set(next.keys()));
    return newModelsCount;
  }

  /** Expire catalogs belonging to accounts that are no longer active. */
  retainAccounts(accounts: Iterable<ActiveAccount>): void {
    const previous = this.activeAccountGenerations;
    const active = new Map<string, ActiveAccountGeneration>();
    for (const account of accounts) {
      const key = accountKey(typeof account === "string" ? account : account.id);
      const credentialGeneration = typeof account === "string"
        ? null
        : account.generation;
      const prior = previous?.get(key);
      active.set(
        key,
        prior?.credentialGeneration === credentialGeneration
          ? prior
          : { credentialGeneration, epoch: ++this.nextAccountEpoch },
      );
    }
    for (const key of this.accountModels.keys()) {
      const nextGeneration = active.get(key)?.credentialGeneration;
      const previousGeneration = previous?.get(key)?.credentialGeneration;
      if (
        !active.has(key) ||
        (previousGeneration !== undefined && previousGeneration !== nextGeneration)
      ) {
        this.accountModels.delete(key);
        this.snapshotTimes.delete(key);
      }
    }
    for (const key of this.accountModelOwnership.keys()) {
      const nextGeneration = active.get(key)?.credentialGeneration;
      const previousGeneration = previous?.get(key)?.credentialGeneration;
      if (
        !active.has(key) ||
        (previousGeneration !== undefined && previousGeneration !== nextGeneration)
      ) {
        this.accountModelOwnership.delete(key);
      }
    }
    for (const key of this.defaultAgentModelIds.keys()) {
      if (!this.accountModels.has(key)) this.defaultAgentModelIds.delete(key);
    }
    this.activeAccountGenerations = active;
  }

  captureAccountEpoch(
    accountId: string,
    credentialGeneration: string,
  ): number | null | undefined {
    if (!this.activeAccountGenerations) return undefined;
    const active = this.activeAccountGenerations.get(accountKey(accountId));
    if (
      !active ||
      (active.credentialGeneration !== null &&
        active.credentialGeneration !== credentialGeneration)
    ) {
      return null;
    }
    return active.epoch;
  }

  isAccountGenerationActive(
    accountId: string,
    credentialGeneration?: string,
    accountEpoch?: number,
  ): boolean {
    if (!this.activeAccountGenerations) return true;
    const key = accountKey(accountId);
    const active = this.activeAccountGenerations.get(key);
    if (!active) return false;
    if (accountEpoch !== undefined && active.epoch !== accountEpoch) return false;
    return credentialGeneration === undefined ||
      active.credentialGeneration === null ||
      active.credentialGeneration === credentialGeneration;
  }

  getAllModels(): DynamicModelEntry[] {
    const models = new Map<string, DynamicModelEntry>();
    for (const accountCatalog of this.accountModels.values()) {
      for (const [id, model] of accountCatalog) models.set(id, model);
    }
    return Array.from(models.values());
  }

  getModel(id: string): DynamicModelEntry | undefined {
    let match: DynamicModelEntry | undefined;
    const lowerId = id.toLowerCase();
    for (const accountCatalog of this.accountModels.values()) {
      match = accountCatalog.get(lowerId) ?? match;
    }
    return match;
  }

  getAccountSnapshot(accountId: string, credentialGeneration: string): { observedAt: number; models: string[] } | undefined {
    if (!this.isAccountGenerationActive(accountId, credentialGeneration)) return undefined;
    const key = accountKey(accountId);
    const models = this.accountModels.get(key), observedAt = this.snapshotTimes.get(key);
    if (!models || observedAt === undefined) return undefined;
    return { observedAt, models: Array.from(models.values(), model => model.id).sort() };
  }

  hasModelForAccount(accountId: string, id: string): boolean {
    return this.accountModelOwnership
      .get(accountKey(accountId))
      ?.has(id.trim().toLowerCase()) ?? false;
  }

  hasOwnershipForModel(id: string): boolean {
    return this.ownershipScopedModels.has(id.trim().toLowerCase());
  }

  wasDiscovered(id: string): boolean {
    const lower = id.trim().toLowerCase();
    return this.discoveredModels.has(lower);
  }

  getObservedModelId(id: string): string | undefined {
    return this.getModel(id)?.id ??
      this.discoveredModels.get(id.trim().toLowerCase())?.id;
  }

  getDiscoveredQuotaPools(): Record<string, string> {
    const pools = Object.create(null) as Record<string, string>;
    for (const { id, quotaPool } of this.discoveredModels.values()) {
      pools[id] = quotaPool;
    }
    return pools;
  }

  getPersistedSnapshots(accounts: Iterable<PersistedOwnershipAccount>): PersistedDynamicModelSnapshots {
    const snapshots: PersistedDynamicModelSnapshots = { version: 1, accounts: Object.create(null) };
    for (const account of accounts) {
      const id = accountKey(account.id);
      const models = this.accountModels.get(id);
      if (!models) continue;
      snapshots.accounts[id] = {
        credentialGenerationFingerprint: account.credentialGenerationFingerprint,
        capturedAt: this.snapshotTimes.get(id)!,
        models: Array.from(models.values(), (model) => ({ ...model })),
        defaultAgentModelId: this.defaultAgentModelIds.get(id),
      };
    }
    return snapshots;
  }

  restorePersistedSnapshots(value: unknown, accounts: Iterable<PersistedOwnershipAccount>): void {
    if (!isRecord(value) || value.version !== 1 || !isRecord(value.accounts)) return;
    for (const account of accounts) {
      const id = accountKey(account.id);
      const snapshot = value.accounts[id];
      if (!isRecord(snapshot) ||
        snapshot.credentialGenerationFingerprint !== account.credentialGenerationFingerprint ||
        typeof snapshot.capturedAt !== "number" || !Number.isFinite(snapshot.capturedAt) ||
        snapshot.capturedAt <= 0 || !Array.isArray(snapshot.models)) continue;
      const models = new Map<string, DynamicModelEntry>();
      let valid = true;
      for (const raw of snapshot.models) {
        if (!isRecord(raw)) {
          valid = false;
          break;
        }
        const validPool =
          typeof raw.quotaPool === "string" &&
          raw.quotaPool.length > 0 &&
          raw.quotaPool.length <= 64 &&
          /^[a-z0-9][a-z0-9._:-]*$/.test(raw.quotaPool) &&
          raw.quotaPool !== "__proto__" &&
          raw.quotaPool !== "constructor" &&
          raw.quotaPool !== "prototype";
        const validThinkingLevel =
          raw.thinkingLevel === undefined ||
          (typeof raw.thinkingLevel === "string" && raw.thinkingLevel.trim().length > 0) ||
          (typeof raw.thinkingLevel === "number" && Number.isInteger(raw.thinkingLevel) && raw.thinkingLevel > 0);
        if (typeof raw.id !== "string" || !isDiscoverableModelId(raw.id) ||
          typeof raw.family !== "string" || !isSafeModelId(raw.family) ||
          !validPool ||
          !["ctx", "maxOutputTokens"].every((key) => typeof raw[key] === "number" && Number.isFinite(raw[key]) && raw[key] > 0) ||
          typeof raw.thinkingBudget !== "number" || !Number.isFinite(raw.thinkingBudget) || raw.thinkingBudget < -1 ||
          (raw.thinkingBudget < 0 && raw.thinkingBudget !== -1) ||
          (raw.minThinkingBudget !== undefined && (typeof raw.minThinkingBudget !== "number" || !Number.isFinite(raw.minThinkingBudget) || raw.minThinkingBudget < 0)) ||
          !validThinkingLevel ||
          !["multimodal", "tools", "isThinking", "isTiered"].every((key) => typeof raw[key] === "boolean") ||
          (raw.displayName !== undefined && typeof raw.displayName !== "string")) {
          valid = false;
          break;
        }
        models.set(raw.id.trim().toLowerCase(), {
          id: raw.id.trim(),
          family: raw.family as string,
          quotaPool: raw.quotaPool as string,
          ctx: raw.ctx as number,
          maxOutputTokens: raw.maxOutputTokens as number,
          thinkingBudget: raw.thinkingBudget as number,
          ...(raw.minThinkingBudget !== undefined ? { minThinkingBudget: raw.minThinkingBudget as number } : {}),
          ...(raw.thinkingLevel !== undefined
            ? {
                thinkingLevel:
                  typeof raw.thinkingLevel === "string"
                    ? raw.thinkingLevel.trim()
                    : (raw.thinkingLevel as number),
              }
            : {}),
          multimodal: raw.multimodal as boolean,
          tools: raw.tools as boolean,
          isThinking: raw.isThinking as boolean,
          isTiered: raw.isTiered as boolean,
          ...(raw.displayName !== undefined ? { displayName: raw.displayName as string } : {}),
        });
      }
      const defaultId = snapshot.defaultAgentModelId;
      if (!valid || (defaultId !== undefined && (typeof defaultId !== "string" || !isSafeModelId(defaultId)))) continue;
      this.accountModels.set(id, models);
      this.snapshotTimes.set(id, snapshot.capturedAt);
      this.accountModelOwnership.set(id, new Set(models.keys()));
      this.defaultAgentModelIds.delete(id);
      if (typeof defaultId === "string") this.defaultAgentModelIds.set(id, defaultId);
      for (const [key, model] of models) {
        this.discoveredModels.set(key, { id: model.id, quotaPool: model.quotaPool });
        this.ownershipScopedModels.add(key);
      }
    }
  }

  getPersistedModelOwnership(
    accounts: Iterable<PersistedOwnershipAccount>,
  ): PersistedDynamicModelOwnership {
    const persistedAccounts = Object.create(null) as PersistedDynamicModelOwnership["accounts"];
    for (const account of accounts) {
      const id = accountKey(account.id);
      const models = this.accountModelOwnership.get(id);
      if (!models) continue;
      persistedAccounts[id] = {
        credentialGenerationFingerprint:
          account.credentialGenerationFingerprint,
        models: Array.from(models).sort(),
      };
    }
    return {
      scopedModels: Array.from(this.ownershipScopedModels).sort(),
      accounts: persistedAccounts,
    };
  }

  restorePersistedModelOwnership(
    value: unknown,
    accounts: Iterable<PersistedOwnershipAccount>,
  ): void {
    if (
      !isRecord(value) ||
      !Array.isArray(value.scopedModels) ||
      !isRecord(value.accounts)
    ) return;

    const expectedGenerations = new Map(
      Array.from(accounts, (account) => [
        accountKey(account.id),
        account.credentialGenerationFingerprint,
      ]),
    );
    const scopedModels = new Set<string>();
    for (const rawModel of value.scopedModels) {
      if (typeof rawModel !== "string") continue;
      const model = rawModel.trim().toLowerCase();
      if (
        isDiscoverableModelId(model) &&
        this.discoveredModels.has(model)
      ) scopedModels.add(model);
    }

    const restoredAccounts = new Map<string, Set<string>>();
    for (const [rawAccountId, rawSnapshot] of Object.entries(value.accounts)) {
      const accountId = accountKey(rawAccountId);
      const expectedGeneration = expectedGenerations.get(accountId);
      if (
        !expectedGeneration ||
        !isRecord(rawSnapshot) ||
        rawSnapshot.credentialGenerationFingerprint !== expectedGeneration ||
        !Array.isArray(rawSnapshot.models)
      ) continue;
      const models = new Set<string>();
      for (const rawModel of rawSnapshot.models) {
        if (typeof rawModel !== "string") continue;
        const model = rawModel.trim().toLowerCase();
        if (scopedModels.has(model)) models.add(model);
      }
      restoredAccounts.set(accountId, models);
    }

    for (const model of scopedModels) this.ownershipScopedModels.add(model);
    for (const [accountId, models] of restoredAccounts) {
      this.accountModelOwnership.set(accountId, models);
    }
  }

  restoreDiscoveredQuotaPools(value: unknown): void {
    if (!isRecord(value)) return;
    for (const [rawId, rawPool] of Object.entries(value)) {
      const id = rawId.trim();
      const quotaPool = typeof rawPool === "string"
        ? rawPool.trim().toLowerCase()
        : "";
      const validPool =
        quotaPool.length > 0 &&
        quotaPool.length <= 64 &&
        /^[a-z0-9][a-z0-9._:-]*$/.test(quotaPool) &&
        quotaPool !== "__proto__" &&
        quotaPool !== "constructor" &&
        quotaPool !== "prototype";
      if (!isDiscoverableModelId(id) || !validPool) continue;
      this.discoveredModels.set(id.toLowerCase(), { id, quotaPool });
    }
  }

  getModelSpec(id: string): ModelSpec | undefined {
    const entry = this.getModel(id);
    if (!entry) return undefined;
    return {
      maxOutputTokens: entry.maxOutputTokens,
      thinkingBudget: entry.thinkingBudget,
      ...(entry.minThinkingBudget !== undefined
        ? { minThinkingBudget: entry.minThinkingBudget }
        : {}),
      ...(entry.thinkingLevel !== undefined
        ? { thinkingLevel: entry.thinkingLevel }
        : {}),
      isThinking: entry.isThinking,
      contextWindow: entry.ctx,
    };
  }

  getContextWindow(id: string): number | undefined {
    return this.getModel(id)?.ctx;
  }

  isTiered(id: string): boolean {
    const lowerId = id.toLowerCase();
    return lowerId.includes("-tiered") || (this.getModel(lowerId)?.isTiered ?? false);
  }

  resolveQuotaPool(id: string): string | undefined {
    const lowerId = id.trim().toLowerCase();
    return this.getModel(lowerId)?.quotaPool ??
      this.discoveredModels.get(lowerId)?.quotaPool;
  }

  resolveQuotaPoolForAccount(accountId: string, id: string): string | undefined {
    const lowerId = id.trim().toLowerCase();
    return this.accountModels.get(accountKey(accountId))?.get(lowerId)?.quotaPool ??
      this.resolveQuotaPool(lowerId);
  }

  hasQuotaPool(poolKey: string, accountId?: string): boolean {
    const targetPool = poolKey.trim().toLowerCase();
    if (!targetPool) return false;
    if (accountId) {
      const scoped = this.accountModels.get(accountKey(accountId));
      if (scoped) {
        for (const entry of scoped.values()) {
          if (entry.quotaPool === targetPool) return true;
        }
      }
    }
    for (const accountCatalog of this.accountModels.values()) {
      for (const entry of accountCatalog.values()) {
        if (entry.quotaPool === targetPool) return true;
      }
    }
    for (const entry of this.discoveredModels.values()) {
      if (entry.quotaPool === targetPool) return true;
    }
    return false;
  }

  getModelsForQuotaPool(quotaPool: string, accountId?: string): DynamicModelEntry[] {
    const targetPool = quotaPool.trim().toLowerCase();
    if (accountId) {
      const scoped = this.accountModels.get(accountKey(accountId));
      return scoped
        ? Array.from(scoped.values()).filter((entry) => entry.quotaPool === targetPool)
        : [];
    }
    return this.getAllModels().filter((entry) => entry.quotaPool === targetPool);
  }

  getDefaultAgentModelId(): string | null {
    return Array.from(this.defaultAgentModelIds.values()).at(-1) ?? null;
  }
}

export const dynamicCatalog = DynamicModelRegistry.getInstance();
