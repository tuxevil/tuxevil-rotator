// Runtime discovery for the OpenCode Zen model catalog.
//
// `/zen/v1/models` is public, so discovery works before the first login and
// keeps working when every Zen account is temporarily unusable.

import { fetchWithRetry } from "../../fetch-with-retry.js";
import type { AccountRuntime } from "../../types.js";
import { getAccountProxyDispatcher } from "../proxy-dispatcher.js";
import {
  OPENCODE_ZEN_MODELS_URL,
  OPENCODE_ZEN_USER_AGENT,
  parseOpenCodeZenCatalogResponse,
  setDiscoveredOpenCodeZenModels,
  type OpenCodeZenModelSpec,
} from "./catalog.js";
import { getOpenCodeZenApiKey, OPENCODE_ZEN_PROVIDER_ID } from "./credentials.js";

/**
 * Fetch and cache the live catalog. Returns null on network, HTTP or parse
 * failure; callers keep the previous (or curated) list in that case.
 */
export async function discoverOpenCodeZenModels(
  account?: AccountRuntime,
): Promise<OpenCodeZenModelSpec[] | null> {
  const apiKey = account ? getOpenCodeZenApiKey(account.config) : undefined;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": OPENCODE_ZEN_USER_AGENT,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const response = await fetchWithRetry(OPENCODE_ZEN_MODELS_URL, {
      method: "GET",
      headers,
      timeoutMs: 8000,
      dispatcher: account
        ? getAccountProxyDispatcher(account, OPENCODE_ZEN_PROVIDER_ID)
        : undefined,
    });
    if (!response.ok) return null;
    const models = parseOpenCodeZenCatalogResponse(await response.json());
    if (models.length === 0) return null;
    setDiscoveredOpenCodeZenModels(models);
    return models;
  } catch {
    // Discovery is optional; the curated fallback remains available.
    return null;
  }
}
