import type { AccountConfig } from "../../types.js";
import type { CredentialValidationResult } from "../adapter.js";
import { getCredential } from "../credential-helpers.js";
import { runAcpLogin } from "./acp-login.js";
import { ANTIGRAVITY_AGY_PROVIDER_ID } from "./identity.js";
import { getAgyAccountVault } from "./vault.js";

export async function runAgyLogin(): Promise<AccountConfig> {
  const vault = getAgyAccountVault();
  const entry = await runAcpLogin(vault);
  return vault.toAccountConfig(entry);
}

export async function importAgyKeychainLogin(): Promise<AccountConfig> {
  const vault = getAgyAccountVault();
  const entry = await vault.importCurrent();
  return vault.toAccountConfig(entry);
}

export async function importCcSwitchAgyAccounts(
  sourcePath?: string,
): Promise<{ accounts: AccountConfig[]; skipped: string[] }> {
  const vault = getAgyAccountVault();
  const result = await vault.importFromCcSwitch(sourcePath);
  return {
    accounts: result.imported.map((entry) => vault.toAccountConfig(entry)),
    skipped: result.skipped,
  };
}

export async function validateAgyCredentials(
  config: AccountConfig,
): Promise<CredentialValidationResult> {
  const cred = getCredential(config, ANTIGRAVITY_AGY_PROVIDER_ID);
  if (!cred) {
    return {
      ok: false,
      status: 0,
      error: `Missing ${ANTIGRAVITY_AGY_PROVIDER_ID} provider credential`,
    };
  }
  if (!cred.refreshToken?.trim() && !cred.providerAccountId?.trim()) {
    return {
      ok: false,
      status: 0,
      error: `Missing refreshToken or providerAccountId for ${ANTIGRAVITY_AGY_PROVIDER_ID}`,
    };
  }
  return { ok: true };
}
