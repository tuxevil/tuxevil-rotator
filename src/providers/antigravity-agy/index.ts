// Antigravity AGY (`antigravity-agy`) provider adapter:
// Combines cc-switch's safe local account vault/keychain rotation with
// Antigravity.app's official `language_server` Connect-RPC runtime.

import type { AccountRuntime } from "../../types.js";
import type {
  ModelListContext,
  ProviderAdapter,
  ProviderModel,
  QuotaFetchContext,
} from "../adapter.js";
import { createGoogleStreamAccumulator } from "../google-antigravity/forward.js";
import {
  AGY_QUOTA_POOL_CLAUDE,
  AGY_QUOTA_POOL_GEMINI,
  agyModelCatalog,
  resolveAgyQuotaPool,
} from "./catalog.js";
import { forwardAgyRequest } from "./forward.js";
import { ANTIGRAVITY_AGY_PROVIDER_ID } from "./identity.js";
import { runAgyLogin, validateAgyCredentials } from "./login.js";
import { fetchAgyQuota } from "./quota.js";
import { getAgyAccountVault } from "./vault.js";

export const antigravityAgyAdapter: ProviderAdapter = {
  id: ANTIGRAVITY_AGY_PROVIDER_ID,
  displayName: "Antigravity AGY",
  credentialKind: "oauth",
  tierRanking: {
    ultra: 0,
    pro: 1,
    plus: 2,
    free: 3,
    unknown: 4,
  },
  features: {
    circuitBreakers: true,
    concurrencyLimits: true,
    proactiveRotation: false,
  },

  runLogin: runAgyLogin,
  validateCredentials: validateAgyCredentials,

  hasValidCredentials(account: AccountRuntime): boolean {
    return getAgyAccountVault().hasUsableCredentialSync(account);
  },

  async ensureValidToken(account: AccountRuntime): Promise<void> {
    const entry = await getAgyAccountVault().resolveAccount(account);
    if (!entry) {
      throw new Error(
        `Account ${account.config.email} has no credential in the Antigravity AGY vault; run login or import first`,
      );
    }
    if (entry.requires_reauth) {
      throw new Error(
        `Account ${account.config.email} requires re-authentication in Antigravity AGY`,
      );
    }
    // Official OAuth token refresh is delegated to Antigravity's `language_server`
    // and absorbed back into the vault after RPC execution.
  },

  getAuthHeader(): string {
    return "Bearer agy-managed";
  },

  shouldRetryOnQuotaExhaustion(): boolean {
    return true;
  },

  async fetchQuota(account: AccountRuntime, ctx: QuotaFetchContext): Promise<void> {
    await fetchAgyQuota(account, ctx);
  },

  forwardRequest: forwardAgyRequest,
  createStreamAccumulator: createGoogleStreamAccumulator,

  listModels(context: ModelListContext): ProviderModel[] {
    const ids = context.agyModels ?? [];
    return ids.map((id) => {
      const entry = agyModelCatalog.getModel(id);
      return {
        id,
        contextWindow: entry?.contextWindow ?? null,
        quotaPool: entry?.quotaPool ?? resolveAgyQuotaPool(id),
        source: "discovered",
      };
    });
  },

  ownsModel(model: string, context?: { agyModels?: Set<string> }): boolean {
    if (context?.agyModels?.has(model)) return true;
    return agyModelCatalog.hasModel(model);
  },

  getPoolKey(model: string): string {
    return resolveAgyQuotaPool(model);
  },

  getKickstartModelForPool(quotaModelKey: string): string | undefined {
    const poolModels = agyModelCatalog
      .listModels()
      .filter((m) => m.quotaPool === quotaModelKey);
    if (poolModels.length > 0) {
      const preferred = poolModels.find((m) => /(?:low|medium)$/i.test(m.id));
      return (preferred ?? poolModels[0]).id;
    }
    if (quotaModelKey === AGY_QUOTA_POOL_GEMINI) return "gemini-4-hydrogen-low";
    if (quotaModelKey === AGY_QUOTA_POOL_CLAUDE) return "claude-sonnet-5-5-low";
    return undefined;
  },

  getBenchmark() {
    const model =
      agyModelCatalog.getModel("gemini-4-hydrogen-low")?.id ??
      agyModelCatalog.listModels()[0]?.id ??
      "gemini-4-hydrogen-low";
    return {
      body: {
        project: "",
        model,
        request: {
          contents: [{ role: "user", parts: [{ text: "Reply with exactly: OK" }] }],
          generationConfig: { maxOutputTokens: 16 },
        },
      },
      parseUsage(raw: string) {
        let outputTokens = 0;
        for (const event of raw.split(/\r?\n\r?\n/)) {
          const match = event.match(/"candidatesTokenCount"\s*:\s*(\d+)/);
          if (match) {
            outputTokens = Math.max(outputTokens, Number.parseInt(match[1], 10));
          }
        }
        return { outputTokens };
      },
      parseText(raw: string) {
        const acc = createGoogleStreamAccumulator();
        acc.append(raw);
        acc.final();
        return acc.getText();
      },
    };
  },
};

export { shutdownAllAgyLanguageServers } from "./ls-manager.js";
export {
  importAgyKeychainLogin,
  importCcSwitchAgyAccounts,
  runAgyLogin,
  validateAgyCredentials,
} from "./login.js";
export {
  DEFAULT_AGY_AUTO_INSTALL,
  ensureAgyBinaries,
  getAgyInstallScriptPath,
  isAgyAutoInstallDisabled,
  isAgyAutoInstallEnabled,
  type EnsureAgyBinariesOptions,
  type EnsureAgyBinariesResult,
} from "./ensure-binaries.js";
export { agyModelCatalog, parseAgyCliModelsOutput } from "./catalog.js";
export { getAgyAccountVault, AgyAccountVault } from "./vault.js";
