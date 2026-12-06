// Antigravity AGY credential vault & keychain switcher.
// Faithfully implements cc-switch's agy_account rotation model:
// - Stores full native credential JSON per account in agy-accounts.json (0600)
// - Stashes unmanaged/unrecognized logins in agy-login-stash.json before any keychain overwrite
// - Serializes all mutations & keychain switches with a mutex
// - Tracks switch_incomplete across partial failures and verifies keychain readback
// - Also supports isolated per-account --gemini_dir profiles for concurrent language_server workers

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AccountConfig, AccountRuntime } from "../../types.js";
import {
  getCachedAgyAccountsRaw,
  getCachedAgyStashRaw,
  isDbConfigured,
  isSettingsRepositoryInitialized,
  setCachedAgyAccountsRaw,
  setCachedAgyStashRaw,
} from "../../db-store.js";
import { getConfigDir } from "../../paths.js";
import { getCredential, getProviderProjectId } from "../credential-helpers.js";
import {
  ANTIGRAVITY_AGY_PROVIDER_ID,
  emailAccountId,
  identifyAgyCredential,
  isLoggedOutMetadata,
  liveEmailOf,
  refreshTokenOf,
  type AgyIdentityClaims,
  type AgyIdentityStoreView,
} from "./identity.js";
import {
  SystemKeychainStore,
  atomicWritePrivate,
  clearDesktopUserScopeIn,
  decodeAgyCredential,
  defaultDesktopUserDataDir,
  isKeychainSupported,
  writeIsolatedTokenFile,
  type AgyLoginStore,
} from "./keychain.js";
import { findAgyBinary, supportsAcpLogin } from "./acp-login.js";
import {
  UNRECOGNIZED_KEY,
  forgetStashedLogin,
  putStashedLogin,
  type StashStorage,
} from "./stash.js";

export const AGY_VAULT_FILENAME = "agy-accounts.json";
export const AGY_STASH_FILENAME = "agy-login-stash.json";

export interface AgyVaultAccountData {
  sub: string;
  email?: string;
  name?: string;
  credential: Record<string, unknown>;
  authenticated_at: number;
  requires_reauth: boolean;
  last_quota?: unknown;
}

export interface AgyVaultStoreFile {
  version: number;
  accounts: Record<string, AgyVaultAccountData>;
  dismissed: string[];
  dismissed_emails: Record<string, string>;
  switch_incomplete: boolean;
}

type LiveLogin =
  | { kind: "none" }
  | {
      kind: "known";
      credential: Record<string, unknown>;
      claims: AgyIdentityClaims;
    }
  | { kind: "unrecognized"; raw: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyStore(): AgyVaultStoreFile {
  return {
    version: 1,
    accounts: {},
    dismissed: [],
    dismissed_emails: {},
    switch_incomplete: false,
  };
}

function parseStoreFile(raw: string): AgyVaultStoreFile {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return emptyStore();
  const accounts: Record<string, AgyVaultAccountData> = {};
  if (isRecord(parsed.accounts)) {
    for (const [sub, entry] of Object.entries(parsed.accounts)) {
      if (!isRecord(entry) || !isRecord(entry.credential)) continue;
      accounts[sub] = {
        sub: typeof entry.sub === "string" && entry.sub ? entry.sub : sub,
        ...(typeof entry.email === "string" && entry.email ? { email: entry.email } : {}),
        ...(typeof entry.name === "string" && entry.name ? { name: entry.name } : {}),
        credential: entry.credential,
        authenticated_at:
          typeof entry.authenticated_at === "number" ? entry.authenticated_at : 0,
        requires_reauth: entry.requires_reauth === true,
        ...(entry.last_quota !== undefined ? { last_quota: entry.last_quota } : {}),
      };
    }
  }
  const dismissed = Array.isArray(parsed.dismissed)
    ? parsed.dismissed.filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  const dismissed_emails: Record<string, string> = {};
  if (isRecord(parsed.dismissed_emails)) {
    for (const [k, v] of Object.entries(parsed.dismissed_emails)) {
      if (typeof v === "string" && v.length > 0) {
        dismissed_emails[k] = v;
      }
    }
  }
  return {
    version: typeof parsed.version === "number" ? parsed.version : 1,
    accounts,
    dismissed,
    dismissed_emails,
    switch_incomplete: parsed.switch_incomplete === true,
  };
}

function fingerprintOfLive(live: LiveLogin): string | null {
  if (live.kind === "none") return null;
  if (live.kind === "known") return refreshTokenOf(live.credential) ?? null;
  return live.raw;
}

function fillField(
  current: string | undefined,
  incoming: string | undefined,
): { value: string | undefined; changed: boolean } {
  const trimmed = incoming?.trim();
  if (trimmed && current !== trimmed) {
    return { value: trimmed, changed: true };
  }
  return { value: current, changed: false };
}

function upsertVaultAccount(
  store: AgyVaultStoreFile,
  credential: Record<string, unknown>,
  claims: AgyIdentityClaims,
): AgyVaultAccountData {
  const sub = claims.sub ?? "";
  store.dismissed = store.dismissed.filter((id) => id !== sub);
  delete store.dismissed_emails[sub];
  const nowSec = Math.floor(Date.now() / 1000);
  const existing = store.accounts[sub];
  const entry: AgyVaultAccountData = existing ?? {
    sub,
    credential: {},
    authenticated_at: nowSec,
    requires_reauth: false,
  };
  entry.credential = credential;
  entry.requires_reauth = false;
  entry.authenticated_at = nowSec;
  if (claims.email?.trim()) entry.email = claims.email.trim();
  if (claims.name?.trim()) entry.name = claims.name.trim();
  store.accounts[sub] = entry;
  return entry;
}

function absorbLiveIntoStore(
  store: AgyVaultStoreFile,
  live: LiveLogin,
  importUnknown: boolean,
  importDismissed: boolean,
): { id: string | null; changed: boolean } {
  if (live.kind !== "known") {
    return { id: null, changed: false };
  }
  const sub = live.claims.sub ?? "";
  if (!sub) return { id: null, changed: false };

  const existing = store.accounts[sub];
  if (existing) {
    let changed = false;
    if (JSON.stringify(existing.credential) !== JSON.stringify(live.credential)) {
      existing.credential = live.credential;
      existing.requires_reauth = false;
      changed = true;
    }
    const nextEmail = fillField(existing.email, live.claims.email);
    if (nextEmail.changed) {
      existing.email = nextEmail.value;
      changed = true;
    }
    const nextName = fillField(existing.name, live.claims.name);
    if (nextName.changed) {
      existing.name = nextName.value;
      changed = true;
    }
    return { id: sub, changed };
  }

  const dismissed = store.dismissed.includes(sub);
  if (dismissed && !importDismissed) {
    const email = live.claims.email ?? liveEmailOf(live.credential);
    if (email && store.dismissed_emails[sub] !== email) {
      store.dismissed_emails[sub] = email;
      return { id: null, changed: true };
    }
    return { id: null, changed: false };
  }

  if (!importUnknown) {
    return { id: null, changed: false };
  }

  upsertVaultAccount(store, live.credential, live.claims);
  return { id: sub, changed: true };
}

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export interface RestoreSnapshot {
  raw: string;
  accountId: string | null;
}

export interface AgyVaultPersistence {
  readVaultSync(): string | null;
  readVault(): Promise<string | null>;
  writeVault(payload: string): Promise<void>;
  stashTarget: string | StashStorage;
}

function createDbPersistence(): AgyVaultPersistence {
  return {
    readVaultSync: () => getCachedAgyAccountsRaw(),
    readVault: async () => getCachedAgyAccountsRaw(),
    writeVault: (payload: string) => setCachedAgyAccountsRaw(payload),
    stashTarget: {
      label: "rotator_settings:agy_login_stash",
      exists: () => getCachedAgyStashRaw() !== null,
      read: async () => getCachedAgyStashRaw(),
      write: (payload: string) => setCachedAgyStashRaw(payload),
    },
  };
}

export class AgyAccountVault {
  private readonly explicitDataDir?: string;
  private readonly explicitPersistence?: AgyVaultPersistence;
  private readonly loginStore: AgyLoginStore;
  private readonly desktopUserDataDir: string | null;
  private readonly mutex = new AsyncMutex();

  constructor(options?: {
    dataDir?: string;
    persistence?: AgyVaultPersistence;
    loginStore?: AgyLoginStore;
    desktopUserDataDir?: string | null;
  }) {
    this.explicitDataDir = options?.dataDir;
    this.explicitPersistence = options?.persistence;
    this.loginStore = options?.loginStore ?? new SystemKeychainStore();
    this.desktopUserDataDir =
      options?.desktopUserDataDir !== undefined
        ? options.desktopUserDataDir
        : defaultDesktopUserDataDir();
  }

  getDataDir(): string {
    return this.explicitDataDir ?? getConfigDir();
  }

  getStorePath(): string {
    return join(this.getDataDir(), AGY_VAULT_FILENAME);
  }

  getStashPath(): string {
    return join(this.getDataDir(), AGY_STASH_FILENAME);
  }

  private createFilePersistence(): AgyVaultPersistence {
    const storePath = this.getStorePath();
    return {
      readVaultSync: () => {
        if (!existsSync(storePath)) return null;
        return readFileSync(storePath, "utf8");
      },
      readVault: async () => {
        try {
          return await readFile(storePath, "utf8");
        } catch (err) {
          if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") {
            return null;
          }
          throw err;
        }
      },
      writeVault: (payload: string) => atomicWritePrivate(storePath, payload),
      stashTarget: this.getStashPath(),
    };
  }

  private resolvePersistence(): AgyVaultPersistence {
    if (this.explicitPersistence) return this.explicitPersistence;
    if (!this.explicitDataDir && isDbConfigured() && isSettingsRepositoryInitialized()) {
      return createDbPersistence();
    }
    return this.createFilePersistence();
  }

  private getStashTarget(): string | StashStorage {
    return this.resolvePersistence().stashTarget;
  }

  private loadStoreSync(): AgyVaultStoreFile {
    try {
      const raw = this.resolvePersistence().readVaultSync();
      if (!raw) return emptyStore();
      return parseStoreFile(raw);
    } catch {
      return emptyStore();
    }
  }

  private async loadStore(): Promise<AgyVaultStoreFile> {
    const raw = await this.resolvePersistence().readVault();
    if (!raw) return emptyStore();
    return parseStoreFile(raw);
  }

  private async persist(store: AgyVaultStoreFile): Promise<void> {
    const payload = JSON.stringify(
      {
        version: 1,
        accounts: store.accounts,
        dismissed: store.dismissed,
        dismissed_emails: store.dismissed_emails,
        switch_incomplete: store.switch_incomplete,
      },
      null,
      2,
    );
    await this.resolvePersistence().writeVault(`${payload}\n`);
  }

  async readLiveWithRaw(
    store: AgyIdentityStoreView,
  ): Promise<{ raw: string | null; live: LiveLogin }> {
    const raw = await this.loginStore.read();
    if (!raw) {
      return { raw: null, live: { kind: "none" } };
    }
    const decoded = (() => {
      try {
        return decodeAgyCredential(raw);
      } catch {
        return null;
      }
    })();
    if (decoded && isLoggedOutMetadata(decoded)) {
      return { raw: null, live: { kind: "none" } };
    }
    if (!decoded || !refreshTokenOf(decoded)) {
      return { raw, live: { kind: "unrecognized", raw } };
    }
    const claims = identifyAgyCredential(store, decoded);
    if (!claims) {
      return { raw, live: { kind: "unrecognized", raw } };
    }
    return { raw, live: { kind: "known", credential: decoded, claims } };
  }

  private async refreshOrStash(
    store: AgyVaultStoreFile,
    live: LiveLogin,
    raw: string,
  ): Promise<{ id: string | null; changed: boolean }> {
    if (live.kind === "known") {
      const key = live.claims.sub || UNRECOGNIZED_KEY;
      if (!Object.prototype.hasOwnProperty.call(store.accounts, key)) {
        await putStashedLogin(this.getStashTarget(), key, raw);
      }
    } else if (live.kind === "unrecognized") {
      await putStashedLogin(this.getStashTarget(), UNRECOGNIZED_KEY, live.raw);
    }
    return absorbLiveIntoStore(store, live, false, false);
  }

  async listAccounts(): Promise<AgyVaultAccountData[]> {
    const store = await this.loadStore();
    return Object.values(store.accounts).sort(
      (a, b) => a.authenticated_at - b.authenticated_at,
    );
  }

  listAccountsSync(): AgyVaultAccountData[] {
    const store = this.loadStoreSync();
    return Object.values(store.accounts).sort(
      (a, b) => a.authenticated_at - b.authenticated_at,
    );
  }

  /**
   * Look up a stored vault account matching an AccountConfig / AccountRuntime
   * by providerAccountId (sub), refreshToken, or email.
   */
  resolveAccountSync(account: AccountConfig | AccountRuntime): AgyVaultAccountData | null {
    const config = "config" in account ? account.config : account;
    const store = this.loadStoreSync();
    const cred = getCredential(config, ANTIGRAVITY_AGY_PROVIDER_ID);
    const sub = cred?.providerAccountId?.trim();
    if (sub && store.accounts[sub]) {
      return store.accounts[sub];
    }
    const rt = cred?.refreshToken?.trim();
    if (rt) {
      const byToken = Object.values(store.accounts).find(
        (entry) => refreshTokenOf(entry.credential) === rt,
      );
      if (byToken) return byToken;
    }
    const emailLower = config.email?.trim().toLowerCase();
    if (emailLower) {
      const byEmail = Object.values(store.accounts).find(
        (entry) => entry.email?.trim().toLowerCase() === emailLower,
      );
      if (byEmail) return byEmail;
    }
    return null;
  }

  async resolveAccount(account: AccountConfig | AccountRuntime): Promise<AgyVaultAccountData | null> {
    const config = "config" in account ? account.config : account;
    const store = await this.loadStore();
    const cred = getCredential(config, ANTIGRAVITY_AGY_PROVIDER_ID);
    const sub = cred?.providerAccountId?.trim();
    if (sub && store.accounts[sub]) {
      return store.accounts[sub];
    }
    const rt = cred?.refreshToken?.trim();
    if (rt) {
      const byToken = Object.values(store.accounts).find(
        (entry) => refreshTokenOf(entry.credential) === rt,
      );
      if (byToken) return byToken;
    }
    const emailLower = config.email?.trim().toLowerCase();
    if (emailLower) {
      const byEmail = Object.values(store.accounts).find(
        (entry) => entry.email?.trim().toLowerCase() === emailLower,
      );
      if (byEmail) return byEmail;
    }
    return null;
  }

  hasUsableCredentialSync(account: AccountConfig | AccountRuntime): boolean {
    const entry = this.resolveAccountSync(account);
    if (entry && !entry.requires_reauth && Boolean(refreshTokenOf(entry.credential))) {
      return true;
    }
    const config = "config" in account ? account.config : account;
    const cred = getCredential(config, ANTIGRAVITY_AGY_PROVIDER_ID);
    return Boolean(cred?.refreshToken?.trim() || cred?.providerAccountId?.trim());
  }

  toAccountConfig(entry: AgyVaultAccountData): AccountConfig {
    const email =
      entry.email?.trim() ||
      (entry.sub.startsWith("email:") ? entry.sub.slice("email:".length) : "") ||
      `${entry.sub}@agy.local`;
    const rt = refreshTokenOf(entry.credential);
    return {
      email,
      ...(entry.name?.trim() ? { label: entry.name.trim() } : {}),
      provider: ANTIGRAVITY_AGY_PROVIDER_ID,
      credentials: [
        {
          provider: ANTIGRAVITY_AGY_PROVIDER_ID,
          providerAccountId: entry.sub,
          ...(rt ? { refreshToken: rt } : {}),
        },
      ],
    };
  }

  async importCurrent(): Promise<AgyVaultAccountData> {
    if (!isKeychainSupported()) {
      throw new Error("Antigravity keychain import is only supported on macOS, Linux, and Windows.");
    }
    return this.mutex.run(async () => {
      const store = await this.loadStore();
      const { raw, live } = await this.readLiveWithRaw(store);
      if (live.kind === "none") {
        throw new Error("Antigravity is not signed in in the OS keychain.");
      }
      if (live.kind === "unrecognized") {
        await putStashedLogin(this.getStashTarget(), UNRECOGNIZED_KEY, raw ?? live.raw);
        throw new Error(
          "Antigravity sign-in in the OS keychain is in an unrecognized format (backed up to stash).",
        );
      }
      const { id, changed } = absorbLiveIntoStore(store, live, true, true);
      if (changed) {
        await this.persist(store);
      }
      if (!id || !store.accounts[id]) {
        throw new Error("Failed to identify Antigravity account in OS keychain.");
      }
      await forgetStashedLogin(this.getStashTarget(), id).catch(() => undefined);
      return store.accounts[id];
    });
  }

  async absorbCredential(credential: Record<string, unknown>): Promise<AgyVaultAccountData> {
    if (!refreshTokenOf(credential)) {
      throw new Error("Antigravity credential is missing a refresh token.");
    }
    return this.mutex.run(async () => {
      const store = await this.loadStore();
      const claims = identifyAgyCredential(store, credential);
      if (!claims?.sub) {
        throw new Error("Unable to identify Antigravity account from credential.");
      }
      const entry = upsertVaultAccount(store, credential, claims);
      await forgetStashedLogin(this.getStashTarget(), entry.sub).catch(() => undefined);
      await this.persist(store);
      return entry;
    });
  }

  async importFromCcSwitchObject(parsed: unknown): Promise<{
    imported: AgyVaultAccountData[];
    skipped: string[];
  }> {
    if (!isRecord(parsed) || !isRecord(parsed.accounts)) {
      throw new Error("Invalid cc-switch agy_accounts.json format (expected top-level accounts object).");
    }
    const rawAccounts = parsed.accounts;

    return this.mutex.run(async () => {
      const store = await this.loadStore();
      const imported: AgyVaultAccountData[] = [];
      const skipped: string[] = [];

      for (const [subKey, rawEntry] of Object.entries(rawAccounts)) {
        if (!isRecord(rawEntry) || !isRecord(rawEntry.credential)) {
          skipped.push(subKey);
          continue;
        }
        if (!refreshTokenOf(rawEntry.credential)) {
          skipped.push(subKey);
          continue;
        }
        const sub =
          typeof rawEntry.sub === "string" && rawEntry.sub.trim()
            ? rawEntry.sub.trim()
            : subKey;
        const email =
          typeof rawEntry.email === "string" && rawEntry.email.trim()
            ? rawEntry.email.trim()
            : liveEmailOf(rawEntry.credential);
        const name =
          typeof rawEntry.name === "string" && rawEntry.name.trim()
            ? rawEntry.name.trim()
            : undefined;
        const entry = upsertVaultAccount(store, rawEntry.credential, {
          sub,
          ...(email ? { email } : {}),
          ...(name ? { name } : {}),
        });
        if (typeof rawEntry.authenticated_at === "number" && rawEntry.authenticated_at > 0) {
          entry.authenticated_at = rawEntry.authenticated_at;
        }
        if (rawEntry.last_quota !== undefined) {
          entry.last_quota = rawEntry.last_quota;
        }
        entry.requires_reauth = rawEntry.requires_reauth === true;
        imported.push(entry);
        await forgetStashedLogin(this.getStashTarget(), sub).catch(() => undefined);
      }

      if (imported.length > 0) {
        await this.persist(store);
      }
      return { imported, skipped };
    });
  }

  async importFromCcSwitch(sourcePath?: string): Promise<{
    imported: AgyVaultAccountData[];
    skipped: string[];
  }> {
    const targetPath = sourcePath ?? join(homedir(), ".cc-switch", "agy_accounts.json");
    const raw = await readFile(targetPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.accounts)) {
      throw new Error(`Invalid cc-switch agy_accounts.json format at ${targetPath}`);
    }
    return this.importFromCcSwitchObject(parsed);
  }

  /**
   * Prepare for `agy acp --login`: refresh/stash any existing OS keychain login
   * and optionally delete the keychain entry so `agy` does not reuse an existing login.
   */
  async prepareKeychainForLogin(options?: {
    clearKeychain?: boolean;
  }): Promise<{ baseline: string | null; restore: RestoreSnapshot | null }> {
    return this.mutex.run(async () => {
      const store = await this.loadStore();
      const { raw, live } = await this.readLiveWithRaw(store);
      if (!raw) {
        return { baseline: null, restore: null };
      }
      const baseline = fingerprintOfLive(live);
      const { id, changed } = await this.refreshOrStash(store, live, raw);
      if (changed) {
        await this.persist(store);
      }
      if (options?.clearKeychain) {
        await this.loginStore.delete();
      }
      return {
        baseline,
        restore: { raw, accountId: id },
      };
    });
  }

  async restoreKeychainIfEmpty(restore: RestoreSnapshot | null): Promise<void> {
    if (!restore) return;
    await this.mutex.run(async () => {
      const current = await this.loginStore.read();
      if (current !== null) return;
      await this.loginStore.write(restore.raw);
    });
  }

  async finalizeLiveKeychainLogin(): Promise<AgyVaultAccountData> {
    return this.mutex.run(async () => {
      const store = await this.loadStore();
      const { live } = await this.readLiveWithRaw(store);
      if (live.kind !== "known") {
        throw new Error(
          "Antigravity sign-in completed, but no valid account credential was found in the OS keychain.",
        );
      }
      const { id } = absorbLiveIntoStore(store, live, true, true);
      if (!id || !store.accounts[id]) {
        throw new Error("Failed to store signed-in Antigravity account.");
      }
      await forgetStashedLogin(this.getStashTarget(), id).catch(() => undefined);
      store.switch_incomplete = true;
      await this.persist(store);

      const entry = store.accounts[id];
      await this.loginStore.syncFallback(entry.credential);
      if (this.desktopUserDataDir) {
        await clearDesktopUserScopeIn(this.desktopUserDataDir);
      }
      store.switch_incomplete = false;
      await this.persist(store);
      return entry;
    });
  }

  /**
   * Switch the global OS keychain login to `accountId` using cc-switch's
   * exact safety protocol (stash live, mark switch_incomplete, write, readback
   * verify up to 2 times, sync fallback file, clear desktop scope).
   */
  async switchKeychainTo(accountId: string): Promise<AgyVaultAccountData> {
    if (!isKeychainSupported()) {
      throw new Error("Switching Antigravity accounts in keychain is only supported on macOS, Linux, and Windows.");
    }
    return this.mutex.run(async () => {
      const store = await this.loadStore();
      const target = store.accounts[accountId];
      if (!target) {
        throw new Error(`Antigravity AGY account not found in vault: ${accountId}`);
      }
      if (target.requires_reauth) {
        throw new Error(`Antigravity AGY account ${target.email || accountId} requires re-authentication.`);
      }

      const { raw, live } = await this.readLiveWithRaw(store);
      let currentId: string | null = null;
      if (raw) {
        const res = await this.refreshOrStash(store, live, raw);
        currentId = res.id;
        if (res.changed) {
          await this.persist(store);
        }
      }

      const alreadyCurrent = currentId === accountId;
      if (alreadyCurrent && !store.switch_incomplete) {
        return store.accounts[accountId];
      }

      if (alreadyCurrent) {
        const latestCred = store.accounts[accountId].credential;
        await this.loginStore.syncFallback(latestCred);
        if (this.desktopUserDataDir) {
          await clearDesktopUserScopeIn(this.desktopUserDataDir);
        }
        store.switch_incomplete = false;
        await this.persist(store);
        return store.accounts[accountId];
      }

      store.switch_incomplete = true;
      await this.persist(store);

      const expectedRt = refreshTokenOf(target.credential);
      await this.loginStore.writeCredential(target.credential);

      for (let attempt = 0; attempt < 2; attempt++) {
        const verify = await this.readLiveWithRaw(store);
        if (verify.live.kind === "known") {
          const writtenRt = refreshTokenOf(verify.live.credential);
          if (writtenRt && writtenRt === expectedRt) {
            await this.loginStore.syncFallback(verify.live.credential);
            if (this.desktopUserDataDir) {
              await clearDesktopUserScopeIn(this.desktopUserDataDir);
            }
            store.switch_incomplete = false;
            await this.persist(store);
            return store.accounts[accountId];
          }
        }
      }

      throw new Error(
        "The keychain write completed, but agy's current account could not be verified on readback.",
      );
    });
  }

  /**
   * Write the account's credential into an isolated per-account HOME/.gemini
   * so `language_server` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, `HOME=homeDir`,
   * and `--gemini_dir geminiDir` runs without reading or mutating the host keychain
   * or `~/.gemini/jetski-standalone-oauth-token`.
   */
  async prepareIsolatedGeminiDir(
    accountId: string,
    baseDir?: string,
  ): Promise<{ homeDir: string; geminiDir: string; tokenFilePath: string; entry: AgyVaultAccountData }> {
    return this.mutex.run(async () => {
      const store = await this.loadStore();
      const entry = store.accounts[accountId];
      if (!entry) {
        throw new Error(`Antigravity AGY account not found in vault: ${accountId}`);
      }
      if (entry.requires_reauth) {
        throw new Error(`Antigravity AGY account ${entry.email || accountId} requires re-authentication.`);
      }
      const root = baseDir ?? join(this.getDataDir(), "agy-profiles");
      const safeDirName = createHash("sha256").update(accountId).digest("hex").slice(0, 24);
      const homeDir = join(root, safeDirName);
      const geminiDir = join(homeDir, ".gemini");
      const tokenFilePath = await writeIsolatedTokenFile(geminiDir, entry.credential);
      await clearDesktopUserScopeIn(join(homeDir, ".config", "antigravity")).catch(() => undefined);
      return { homeDir, geminiDir, tokenFilePath, entry };
    });
  }

  async absorbRefreshedCredential(
    accountId: string,
    credential: Record<string, unknown>,
  ): Promise<void> {
    if (!refreshTokenOf(credential)) return;
    await this.mutex.run(async () => {
      const store = await this.loadStore();
      const existing = store.accounts[accountId];
      if (!existing) return;
      if (JSON.stringify(existing.credential) === JSON.stringify(credential)) {
        return;
      }
      existing.credential = credential;
      existing.requires_reauth = false;
      const nextEmail = fillField(existing.email, liveEmailOf(credential));
      if (nextEmail.changed) existing.email = nextEmail.value;
      await this.persist(store);
    });
  }

  async markRequiresReauth(accountId: string): Promise<void> {
    await this.mutex.run(async () => {
      const store = await this.loadStore();
      const existing = store.accounts[accountId];
      if (!existing || existing.requires_reauth) return;
      existing.requires_reauth = true;
      await this.persist(store);
    });
  }

  async removeAccount(email: string, sub?: string): Promise<boolean> {
    return this.mutex.run(async () => {
      const store = await this.loadStore();
      const emailLower = email.trim().toLowerCase();
      let removed = false;
      for (const [key, entry] of Object.entries(store.accounts)) {
        if ((sub && key === sub) || entry.email?.trim().toLowerCase() === emailLower) {
          delete store.accounts[key];
          removed = true;
        }
      }
      if (!removed) return false;
      await this.persist(store);
      return true;
    });
  }

  /**
   * Read the Google projectId if cached by Antigravity or configured on the account.
   */
  getEffectiveProjectId(account: AccountConfig): string {
    return getProviderProjectId(account, ANTIGRAVITY_AGY_PROVIDER_ID);
  }

  /**
   * Inspect local acquisition sources using cc-switch's exact rules:
   * - Reads OS keychain safely (updating refreshed tokens of known accounts without
   *   auto-importing unknown or dismissed accounts, surfacing `uncollectedLogin`)
   * - Detects local `agy` binary + `supportsAcpLogin`
   * - Detects local `~/.cc-switch/agy_accounts.json` if present
   */
  async getLiveAcquisitionStatus(options?: {
    acpBin?: string | null;
    checkAcpSupport?: boolean;
    ccSwitchPath?: string;
  }): Promise<{
    acpAvailable: boolean;
    acpSupported: boolean;
    keychainAvailable: boolean;
    uncollectedLogin: { id: string; email?: string; label: string } | null;
    ccSwitchDetected: { path: string; accountCount: number } | null;
  }> {
    let keychainAvailable = isKeychainSupported();
    let uncollectedLogin: { id: string; email?: string; label: string } | null = null;

    if (keychainAvailable) {
      try {
        await this.mutex.run(async () => {
          const store = await this.loadStore();
          const { live } = await this.readLiveWithRaw(store);
          if (live.kind === "known") {
            const { id, changed } = absorbLiveIntoStore(store, live, false, false);
            if (changed) {
              await this.persist(store);
            }
            if (!id || !store.accounts[id]) {
              const sub = live.claims.sub ?? emailAccountId(liveEmailOf(live.credential) ?? "unknown");
              const email = live.claims.email ?? liveEmailOf(live.credential);
              const label =
                email ||
                live.claims.name ||
                `Google (${sub.slice(0, 6)})`;
              uncollectedLogin = {
                id: sub,
                ...(email ? { email } : {}),
                label,
              };
            }
          }
        });
      } catch {
        keychainAvailable = false;
      }
    }

    const ccPath = options?.ccSwitchPath ?? join(homedir(), ".cc-switch", "agy_accounts.json");
    let ccSwitchDetected: { path: string; accountCount: number } | null = null;
    if (existsSync(ccPath)) {
      try {
        const parsed: unknown = JSON.parse(await readFile(ccPath, "utf8"));
        if (isRecord(parsed) && isRecord(parsed.accounts)) {
          let count = 0;
          for (const rawEntry of Object.values(parsed.accounts)) {
            if (isRecord(rawEntry) && isRecord(rawEntry.credential) && refreshTokenOf(rawEntry.credential)) {
              count++;
            }
          }
          if (count > 0) {
            ccSwitchDetected = { path: ccPath, accountCount: count };
          }
        }
      } catch {
        // Ignore unreadable or invalid local cc-switch store
      }
    }

    const bin = options?.acpBin !== undefined ? options.acpBin : findAgyBinary();
    const acpAvailable = Boolean(bin);
    const acpSupported = bin
      ? options?.checkAcpSupport === false
        ? true
        : await supportsAcpLogin(bin)
      : false;

    return {
      acpAvailable,
      acpSupported,
      keychainAvailable,
      uncollectedLogin,
      ccSwitchDetected,
    };
  }
}

let defaultVault: AgyAccountVault | null = null;

export function getAgyAccountVault(): AgyAccountVault {
  if (!defaultVault) {
    defaultVault = new AgyAccountVault();
  }
  return defaultVault;
}
