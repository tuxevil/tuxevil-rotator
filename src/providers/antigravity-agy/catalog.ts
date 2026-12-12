// Dynamic model catalog for Antigravity AGY (`antigravity-agy`), populated from
// Antigravity's `language_server` (`GetAvailableModels` / `ListAvailableModels`)
// or `agy models --output-format json`.

import { getModelSpec } from "../../compat/model-specs.js";
import type {
  LsGetAvailableModelsResponse,
  LsListAvailableModelsResponse,
  LsModelOption,
} from "./ls-client.js";

export const AGY_QUOTA_POOL_GEMINI = "agy:gemini";
export const AGY_QUOTA_POOL_CLAUDE = "agy:claude";

export interface AgyModelEntry {
  id: string;
  modelEnum: string | number;
  displayName: string;
  quotaPool: string;
  contextWindow: number | null;
  supportsImages?: boolean;
}

export function resolveAgyQuotaPool(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("opus") || lower.includes("sonnet")) {
    return AGY_QUOTA_POOL_CLAUDE;
  }
  return AGY_QUOTA_POOL_GEMINI;
}

export function isUnsupportedAgyChatModel(modelId: string, displayName?: string): boolean {
  const id = modelId.trim().toLowerCase();
  if (!id) return true;
  if (/(?:^|[-_/])(?:nano-banana|imagen|image-gen|image-generation)(?:$|[-_/0-9])/i.test(id)) {
    return true;
  }
  if (displayName && /\b(?:nano\s*banana|image\s+generation)\b/i.test(displayName)) {
    return true;
  }
  return false;
}

export class AgyModelCatalog {
  private readonly byId = new Map<string, AgyModelEntry>();
  private readonly accountModels = new Map<string, Set<string>>();
  private readonly accountMissingModels = new Map<string, Map<string, number>>();

  private normalizeId(id: string): string {
    return id.trim().replace(/^models\//i, "").toLowerCase();
  }

  updateModels(entries: AgyModelEntry[]): void {
    for (const entry of entries) {
      const id = entry.id.trim();
      if (!id || isUnsupportedAgyChatModel(id, entry.displayName)) continue;
      const key = this.normalizeId(id);
      const existing = this.byId.get(key);
      this.byId.set(key, {
        ...existing,
        ...entry,
        id,
      });
    }
  }

  setAccountModels(accountId: string, entries: readonly AgyModelEntry[]): void {
    if (!accountId) return;
    const ids = new Set<string>();
    const missingMap = this.accountMissingModels.get(accountId);
    for (const entry of entries) {
      const rawId = entry.id.trim();
      if (!rawId || isUnsupportedAgyChatModel(rawId, entry.displayName)) continue;
      const clean = this.normalizeId(rawId);
      if (!clean) continue;
      ids.add(clean);
      missingMap?.delete(clean);
    }
    if (missingMap && missingMap.size === 0) {
      this.accountMissingModels.delete(accountId);
    }
    if (ids.size > 0) {
      this.accountModels.set(accountId, ids);
    }
  }

  hasAccountOwnership(accountId: string): boolean {
    return Boolean(accountId) && this.accountModels.has(accountId);
  }

  markAccountModelMissing(
    accountId: string,
    modelId: string,
    ttlMs = 6 * 60 * 60 * 1000,
    now = Date.now(),
  ): void {
    const clean = this.normalizeId(modelId);
    if (!accountId || !clean) return;
    let missingMap = this.accountMissingModels.get(accountId);
    if (!missingMap) {
      missingMap = new Map<string, number>();
      this.accountMissingModels.set(accountId, missingMap);
    }
    missingMap.set(clean, now + Math.max(1_000, ttlMs));
    this.accountModels.get(accountId)?.delete(clean);
  }

  accountHasModel(accountId: string, modelId: string, now = Date.now()): boolean | null {
    const clean = this.normalizeId(modelId);
    if (!accountId || !clean) return null;
    const missingMap = this.accountMissingModels.get(accountId);
    if (missingMap) {
      const expiresAt = missingMap.get(clean);
      if (expiresAt !== undefined) {
        if (expiresAt > now) return false;
        missingMap.delete(clean);
        if (missingMap.size === 0) {
          this.accountMissingModels.delete(accountId);
        }
      }
    }
    const owned = this.accountModels.get(accountId);
    if (owned) {
      return owned.has(clean);
    }
    return null;
  }

  getPersistedAccountOwnership(validAccountIds: Iterable<string>): Record<string, string[]> {
    const valid = new Set(validAccountIds);
    const result: Record<string, string[]> = {};
    for (const [accountId, models] of this.accountModels.entries()) {
      if (!valid.has(accountId) || models.size === 0) continue;
      result[accountId] = Array.from(models).sort();
    }
    return result;
  }

  restorePersistedAccountOwnership(
    ownership: Record<string, string[]> | undefined,
    validAccountIds: Iterable<string>,
  ): void {
    if (!ownership || typeof ownership !== "object") return;
    const valid = new Set(validAccountIds);
    for (const [accountId, modelIds] of Object.entries(ownership)) {
      if (!valid.has(accountId) || !Array.isArray(modelIds)) continue;
      const ids = new Set<string>();
      for (const rawId of modelIds) {
        if (typeof rawId !== "string") continue;
        const clean = this.normalizeId(rawId);
        if (!clean || isUnsupportedAgyChatModel(clean)) continue;
        ids.add(clean);
      }
      if (ids.size > 0) {
        this.accountModels.set(accountId, ids);
      }
    }
  }

  getModel(id: string): AgyModelEntry | undefined {
    const clean = this.normalizeId(id);
    return this.byId.get(clean);
  }

  hasModel(id: string): boolean {
    return this.getModel(id) !== undefined;
  }

  listModels(): AgyModelEntry[] {
    return Array.from(this.byId.values());
  }

  getModelIds(): string[] {
    return this.listModels().map((m) => m.id);
  }

  resolveModelEnum(id: string): string | number {
    const entry = this.getModel(id);
    if (entry && entry.modelEnum !== undefined && entry.modelEnum !== "") {
      return entry.modelEnum;
    }
    return id.trim().replace(/^models\//i, "");
  }

  clearForTest(): void {
    this.byId.clear();
    this.accountModels.clear();
    this.accountMissingModels.clear();
  }
}

export const agyModelCatalog = new AgyModelCatalog();

function toCatalogEntry(opt: LsModelOption): AgyModelEntry | null {
  const rawId =
    (typeof opt.modelId === "string" && opt.modelId.trim()) ||
    (typeof opt.model === "string" && opt.model.trim()) ||
    "";
  if (!rawId) return null;
  const modelEnum = opt.model ?? rawId;
  const displayName = opt.displayName?.trim() || rawId;
  if (isUnsupportedAgyChatModel(rawId, displayName)) return null;
  return {
    id: rawId,
    modelEnum,
    displayName,
    quotaPool: resolveAgyQuotaPool(rawId),
    contextWindow: getModelSpec(rawId).contextWindow ?? null,
  };
}

export function extractModelsFromListAvailableResponse(
  res: LsListAvailableModelsResponse,
): AgyModelEntry[] {
  const seen = new Map<string, AgyModelEntry>();
  const collect = (list?: LsModelOption[]): void => {
    if (!Array.isArray(list)) return;
    for (const opt of list) {
      const entry = toCatalogEntry(opt);
      if (entry && !seen.has(entry.id.toLowerCase())) {
        seen.set(entry.id.toLowerCase(), entry);
      }
    }
  };
  collect(res.models);
  collect(res.modelTiers?.proModels);
  collect(res.modelTiers?.flashModels);
  collect(res.modelTiers?.flashLiteModels);
  return Array.from(seen.values());
}

/**
 * Extract model catalog entries from `GetAvailableModels` Connect-RPC response.
 */
export function extractModelsFromGetAvailableModelsResponse(
  res: LsGetAvailableModelsResponse,
): AgyModelEntry[] {
  const modelsMap = res.response?.models;
  if (!modelsMap || typeof modelsMap !== "object") return [];
  const seen = new Map<string, AgyModelEntry>();
  for (const [key, info] of Object.entries(modelsMap)) {
    const id = key.trim();
    if (!id || seen.has(id.toLowerCase())) continue;
    const modelEnum =
      info?.model !== undefined && info.model !== "" ? info.model : id;
    const displayName = info?.displayName?.trim() || id;
    if (isUnsupportedAgyChatModel(id, displayName)) continue;
    const contextWindow =
      typeof info?.maxTokens === "number" && info.maxTokens > 0
        ? info.maxTokens
        : getModelSpec(id).contextWindow ?? null;
    seen.set(id.toLowerCase(), {
      id,
      modelEnum,
      displayName,
      quotaPool: resolveAgyQuotaPool(id),
      contextWindow,
      supportsImages: info?.supportsImages,
    });
  }
  return Array.from(seen.values());
}

/**
 * Parse `agy models --output-format json` or plain `agy models` output.
 */
export function parseAgyCliModelsOutput(stdout: string): AgyModelEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const list = Array.isArray(parsed)
        ? parsed
        : typeof parsed === "object" &&
            parsed !== null &&
            Array.isArray((parsed as { models?: unknown[] }).models)
          ? (parsed as { models: unknown[] }).models
          : typeof parsed === "object" &&
              parsed !== null &&
              typeof (parsed as { command?: { data?: { models?: unknown[] } } }).command?.data?.models !== "undefined"
            ? ((parsed as { command: { data: { models: unknown[] } } }).command.data.models)
            : [];
      const entries: AgyModelEntry[] = [];
      for (const item of list) {
        if (typeof item === "string" && item.trim()) {
          const id = item.trim();
          if (isUnsupportedAgyChatModel(id)) continue;
          entries.push({
            id,
            modelEnum: id,
            displayName: id,
            quotaPool: resolveAgyQuotaPool(id),
            contextWindow: getModelSpec(id).contextWindow ?? null,
          });
        } else if (typeof item === "object" && item !== null) {
          const obj = item as Record<string, unknown>;
          const id =
            (typeof obj.id === "string" && obj.id.trim()) ||
            (typeof obj.model_id === "string" && obj.model_id.trim()) ||
            (typeof obj.modelId === "string" && obj.modelId.trim()) ||
            "";
          if (!id) continue;
          const displayName =
            (typeof obj.display_name === "string" && obj.display_name.trim()) ||
            (typeof obj.displayName === "string" && obj.displayName.trim()) ||
            (typeof obj.name === "string" && obj.name.trim()) ||
            id;
          if (isUnsupportedAgyChatModel(id, displayName)) continue;
          entries.push({
            id,
            modelEnum:
              (typeof obj.model === "string" || typeof obj.model === "number"
                ? obj.model
                : undefined) ?? id,
            displayName,
            quotaPool: resolveAgyQuotaPool(id),
            contextWindow: getModelSpec(id).contextWindow ?? null,
          });
        }
      }
      if (list.length > 0) return entries;
    } catch {
      // fall through to text line parsing
    }
  }

  const out: AgyModelEntry[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/i);
    if (!match) continue;
    const id = match[1].trim();
    const displayName = match[2].trim();
    if (isUnsupportedAgyChatModel(id, displayName)) continue;
    out.push({
      id,
      modelEnum: id,
      displayName,
      quotaPool: resolveAgyQuotaPool(id),
      contextWindow: getModelSpec(id).contextWindow ?? null,
    });
  }
  return out;
}
