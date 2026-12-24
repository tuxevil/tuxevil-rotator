// Process lifecycle manager for Antigravity.app's `language_server`.
// Replicates Antigravity.app's exact invocation (dist/languageServer.js + dist/lsDefaults.js):
// - Spawns `language_server` with --standalone, --override_ide_name antigravity,
//   --subclient_type hub, --override_user_agent_name antigravity, --https_server_port 0,
//   --http_server_port 0, --app_data_dir, --api_server_url, --cloud_code_endpoint, --gemini_dir
// - Passes ANTIGRAVITY_SERVER_CSRF_TOKEN via child env (never argv) and closes stdin immediately
// - Parses stdout/stderr for /listening on \w+ port at (\d+) for HTTP(S)?\b/i and uses
//   http://127.0.0.1:<port> on Antigravity 2.43.1+ (where --https_server_port 0 disables HTTPS)
//   while retaining https://127.0.0.1:<port> fallback for pre-2.43.1 binaries
// - Supports both isolated per-account `--gemini_dir` file storage (default, concurrent)
//   and serialized OS keychain switching (`ANTIGRAVITY_AGY_AUTH_MODE=keychain`)

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { rotatorEnv } from "../../env.js";
import { logger } from "../../logger.js";
import type { AccountConfig, AccountRuntime } from "../../types.js";
import { ensureAgyBinaries } from "./ensure-binaries.js";
import {
  KEYCHAIN_ACCOUNT,
  KEYCHAIN_SERVICE,
  SystemKeychainStore,
  decodeAgyCredential,
  readIsolatedTokenFile,
} from "./keychain.js";
import { type LsConnectionHandle } from "./ls-client.js";
import { getAgyAccountVault, type AgyAccountVault, type AgyVaultAccountData } from "./vault.js";

const lsLogger = logger.child("provider/antigravity-agy/ls");

export const LS_API_SERVER_URL = "https://generativelanguage.googleapis.com";
export const LS_CLOUD_CODE_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
export const HTTP_PORT_PATTERN = /listening on \w+ port at (\d+) for HTTP\b(?!S)/i;
export const PORT_PATTERN = /listening on \w+ port at (\d+) for HTTP(S)?\b/i;

const LS_STARTUP_TIMEOUT_MS = 60_000;
const LS_IDLE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_WORKERS = 4;

export type AgyAuthMode = "file" | "keychain";

export function resolveAgyAuthMode(): AgyAuthMode {
  const raw = (rotatorEnv("AGY_AUTH_MODE") || process.env.ANTIGRAVITY_AGY_AUTH_MODE || "")
    .trim()
    .toLowerCase();
  if (raw === "keychain") return "keychain";
  return "file";
}

export function resolveLanguageServerBinary(): string | null {
  const override =
    rotatorEnv("AGY_LS_BIN") || process.env.ANTIGRAVITY_AGY_LS_BIN?.trim();
  if (override && existsSync(override)) return override;

  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
          join(home, "Applications/Antigravity.app/Contents/Resources/bin/language_server"),
          join(home, ".local/share/antigravity/resources/bin/language_server"),
          join(home, ".local/share/antigravity/bin/language_server"),
        ]
      : process.platform === "win32"
        ? [
            join(localAppData, "Programs", "Antigravity", "resources", "bin", "language_server.exe"),
            join(localAppData, "antigravity-ls", "resources", "bin", "language_server.exe"),
            join(localAppData, "antigravity-ls", "language_server.exe"),
          ]
        : [
            "/usr/share/antigravity/resources/bin/language_server",
            "/opt/Antigravity/resources/bin/language_server",
            join(home, ".local/share/antigravity/resources/bin/language_server"),
            join(home, ".local/share/antigravity/bin/language_server"),
          ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function detectAntigravityAppVersion(lsBinaryPath?: string): string {
  if (process.platform === "darwin") {
    const plistPath = lsBinaryPath
      ? join(lsBinaryPath, "..", "..", "..", "Info.plist")
      : "/Applications/Antigravity.app/Contents/Info.plist";
    if (existsSync(plistPath)) {
      try {
        const xml = readFileSync(plistPath, "utf8");
        const match = xml.match(
          /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
        );
        if (match?.[1]?.trim()) return match[1].trim();
      } catch {
        // fall back
      }
    }
  }
  return rotatorEnv("ANTIGRAVITY_VERSION") || "2.43.1";
}

export function buildBaseLsArgs(opts: {
  ideVersion: string;
  httpsServerPort: number;
  httpServerPort?: number;
  appDataDir: string;
  geminiDir?: string;
}): string[] {
  return [
    "--standalone",
    "--override_ide_name",
    "antigravity",
    "--subclient_type",
    "hub",
    "--override_ide_version",
    opts.ideVersion,
    "--override_user_agent_name",
    "antigravity",
    "--https_server_port",
    String(opts.httpsServerPort),
    ...(opts.httpServerPort !== undefined
      ? ["--http_server_port", String(opts.httpServerPort)]
      : []),
    "--app_data_dir",
    opts.appDataDir,
    "--api_server_url",
    LS_API_SERVER_URL,
    "--cloud_code_endpoint",
    LS_CLOUD_CODE_ENDPOINT,
    ...(opts.geminiDir ? ["--gemini_dir", opts.geminiDir] : []),
  ];
}

export interface ManagedLsHandle extends LsConnectionHandle {
  accountId: string;
  port: number;
  pid: number | undefined;
  geminiDir: string | null;
  mode: AgyAuthMode;
  lastUsedAt: number;
  inFlight: number;
  consecutiveTimeouts?: number;
  retired?: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  kill(): Promise<void>;
}

function buildLsChildEnv(opts: {
  csrfToken: string;
  forceFileStorage: boolean;
  homeDir?: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_GEMINI_BASE_URL;
  delete env.AGY_LLM_GATEWAY_URL;
  delete env.AGY_LLM_GATEWAY_API_KEY;
  delete env.AGY_LLM_GATEWAY_HEADERS;
  delete env.AGY_LLM_GATEWAY_WIRE_PROTOCOL;
  delete env.AGY_LLM_GATEWAY_MODELS;
  delete env.AGY_LLM_GATEWAY_EXTRA_MODELS;
  delete env.AGY_LLM_GATEWAY_CA_CERT;
  delete env.AGY_LLM_GATEWAY_PROXY_URL;
  delete env.AGY_BROWSER_ACTIVE_PORT_FILE;
  delete env.AGY_BROWSER_WS_URL;

  env.ANTIGRAVITY_SERVER_CSRF_TOKEN = opts.csrfToken;
  env.AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP = "1";
  if (opts.forceFileStorage) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    // language_server reads jetski-standalone-oauth-token from $HOME/.gemini/
    // rather than --gemini_dir, so each isolated worker must have its own HOME.
    if (opts.homeDir) {
      env.HOME = opts.homeDir;
    }
  } else {
    delete env.SSH_CONNECTION;
    delete env.SSH_CLIENT;
    delete env.SSH_TTY;
    delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  }
  return env;
}

export async function spawnLanguageServerProcess(opts: {
  binaryPath: string;
  accountId: string;
  homeDir?: string;
  geminiDir?: string;
  forceFileStorage: boolean;
  ideVersion?: string;
  appDataDir?: string;
  startupTimeoutMs?: number;
}): Promise<ManagedLsHandle> {
  const csrfToken = randomUUID();
  const ideVersion = opts.ideVersion ?? detectAntigravityAppVersion(opts.binaryPath);
  const args = buildBaseLsArgs({
    ideVersion,
    httpsServerPort: 0,
    httpServerPort: 0,
    appDataDir: opts.appDataDir ?? "antigravity",
    geminiDir: opts.geminiDir,
  });
  const env = buildLsChildEnv({
    csrfToken,
    forceFileStorage: opts.forceFileStorage,
    homeDir: opts.homeDir,
  });

  const child: ChildProcess = spawn(opts.binaryPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  // Close stdin immediately (Antigravity.app desktop local mode)
  child.stdin?.on("error", () => undefined);
  child.stdin?.end();

  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  const exitPromise = new Promise<void>((resolve) => {
    child.once("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      resolve();
    });
  });

  const combined = new PassThrough();
  child.stdout?.pipe(combined, { end: false });
  child.stderr?.pipe(combined, { end: false });

  const stderrTail: string[] = [];
  child.stderr?.on("data", (chunk: Buffer | string) => {
    const text = chunk.toString();
    stderrTail.push(text);
    if (stderrTail.length > 20) stderrTail.shift();
  });

  const startupTimeoutMs = opts.startupTimeoutMs ?? LS_STARTUP_TIMEOUT_MS;
  const { port, protocol } = await new Promise<{ port: number; protocol: "http" | "https" }>(
    (resolve, reject) => {
      let settled = false;
      const rl = createInterface({ input: combined, crlfDelay: Infinity });

      const finish = (
        err: Error | null,
        bound?: { port: number; protocol: "http" | "https" },
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rl.close();
        combined.destroy();
        child.stdout?.resume();
        child.stderr?.resume();
        if (err) {
          if (!exited) {
            try {
              child.kill("SIGTERM");
            } catch {
              // ignore
            }
          }
          reject(err);
        } else {
          resolve(bound!);
        }
      };

      const timer = setTimeout(() => {
        finish(
          new Error(
            `Timed out waiting for Antigravity language_server port after ${startupTimeoutMs}ms`,
          ),
        );
      }, startupTimeoutMs);
      timer.unref?.();

      child.once("error", (err) => finish(err));
      child.once("exit", () => {
        finish(
          new Error(
            `Antigravity language_server exited before listening (code=${String(exitCode)}, signal=${String(exitSignal)}): ${stderrTail.join("").slice(-400)}`,
          ),
        );
      });

      rl.on("line", (line) => {
        const m = PORT_PATTERN.exec(line);
        if (m) {
          const parsedPort = Number.parseInt(m[1], 10);
          if (Number.isFinite(parsedPort) && parsedPort > 0) {
            finish(null, {
              port: parsedPort,
              protocol: m[2] ? "https" : "http",
            });
          }
        }
      });
    },
  );

  let killPromise: Promise<void> | null = null;
  const kill = async (): Promise<void> => {
    if (killPromise) return killPromise;
    killPromise = (async () => {
      if (exited || child.exitCode !== null || child.signalCode !== null) {
        exited = true;
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            if (!exited && child.pid) {
              try {
                process.kill(child.pid, "SIGKILL");
              } catch {
                // ignore
              }
            }
            resolve();
          }, 5000);
          t.unref?.();
        }),
      ]);
    })();
    return killPromise;
  };

  return {
    accountId: opts.accountId,
    port,
    baseUrl: `${protocol}://127.0.0.1:${port}`,
    csrfToken,
    pid: child.pid,
    geminiDir: opts.geminiDir ?? null,
    mode: opts.forceFileStorage ? "file" : "keychain",
    lastUsedAt: Date.now(),
    inFlight: 0,
    consecutiveTimeouts: 0,
    retired: false,
    get exited() {
      return exited;
    },
    exitPromise,
    kill,
  };
}

export class AgyLanguageServerManager {
  private readonly vault: AgyAccountVault;
  private readonly workers = new Map<string, ManagedLsHandle>();
  private readonly inflightStarts = new Map<string, Promise<ManagedLsHandle>>();
  private keychainLock: Promise<void> = Promise.resolve();
  private keychainHandle: ManagedLsHandle | null = null;
  private reapTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Retire a wedged or timed-out worker handle so new requests spawn a fresh language_server.
   * Kills immediately once only this call (or none) is in flight or after repeated timeouts.
   */
  recycleWorkerHandle(accountId: string, handle: ManagedLsHandle, reason?: string): void {
    if (handle.exited) {
      return;
    }
    handle.consecutiveTimeouts = (handle.consecutiveTimeouts ?? 0) + 1;
    handle.retired = true;
    if (this.workers.get(accountId) === handle) {
      this.workers.delete(accountId);
    }
    if (this.keychainHandle === handle) {
      this.keychainHandle = null;
    }
    console.warn(
      `[agy-ls] Recycling wedged language_server pid=${handle.pid ?? "unknown"} account=${accountId} inFlight=${handle.inFlight} timeouts=${handle.consecutiveTimeouts}${reason ? ` reason=${reason}` : ""}`,
    );
    if (handle.inFlight <= 1 || handle.consecutiveTimeouts >= 2) {
      void handle.kill().catch(() => undefined);
    }
  }

  /**
   * Retire and kill any cached language_server worker for an account (e.g. after
   * auth expiration or re-authentication so the next call loads fresh credentials).
   */
  invalidateAccountWorker(
    account: AccountConfig | AccountRuntime,
    reason?: string,
  ): void {
    const cfg = "config" in account ? account.config : account;
    const keys = new Set<string>();
    const resolved = this.vault.resolveAccountSync(cfg);
    if (resolved?.sub) keys.add(resolved.sub);
    for (const cred of cfg.credentials ?? []) {
      if (cred.provider === "antigravity-agy" && cred.providerAccountId) {
        keys.add(cred.providerAccountId);
      }
    }
    if (cfg.email) {
      keys.add(`email:${cfg.email.trim().toLowerCase()}`);
    }
    for (const key of keys) {
      const handle = this.workers.get(key);
      if (handle) {
        this.recycleWorkerHandle(key, handle, reason ?? "credential invalidated");
      }
    }
    if (this.keychainHandle && keys.has(this.keychainHandle.accountId)) {
      this.recycleWorkerHandle(
        this.keychainHandle.accountId,
        this.keychainHandle,
        reason ?? "credential invalidated",
      );
    }
  }

  constructor(vault?: AgyAccountVault) {
    this.vault = vault ?? getAgyAccountVault();
  }

  private ensureReaper(): void {
    if (this.reapTimer) return;
    this.reapTimer = setInterval(() => {
      void this.reapIdleWorkers();
    }, 60_000);
    this.reapTimer.unref?.();
  }

  private async reapIdleWorkers(): Promise<void> {
    const now = Date.now();
    for (const [accountId, handle] of this.workers.entries()) {
      if (handle.exited || (handle.inFlight === 0 && now - handle.lastUsedAt > LS_IDLE_TTL_MS)) {
        this.workers.delete(accountId);
        await handle.kill().catch(() => undefined);
      }
    }
    if (
      this.keychainHandle &&
      (this.keychainHandle.exited ||
        (this.keychainHandle.inFlight === 0 &&
          now - this.keychainHandle.lastUsedAt > LS_IDLE_TTL_MS))
    ) {
      const h = this.keychainHandle;
      this.keychainHandle = null;
      await h.kill().catch(() => undefined);
    }
  }

  private async resolveVaultEntry(
    account: AccountConfig | AccountRuntime,
  ): Promise<AgyVaultAccountData> {
    const entry = await this.vault.resolveAccount(account);
    if (!entry) {
      const email = "config" in account ? account.config.email : account.email;
      throw new Error(
        `No Antigravity AGY vault credential found for ${email}. Run 'tuxevil-rotator login --provider antigravity-agy' or '--import-keychain' / '--import-cc-switch'.`,
      );
    }
    return entry;
  }

  async withHandle<T>(
    account: AccountConfig | AccountRuntime,
    fn: (handle: ManagedLsHandle, entry: AgyVaultAccountData) => Promise<T>,
  ): Promise<T> {
    const { result, cleanupDone } = await this.runWithHandleLifetime(
      account,
      async (handle, entry) => ({
        result: await fn(handle, entry),
        completed: Promise.resolve(),
      }),
    );
    await cleanupDone;
    return result;
  }

  /**
   * Like `withHandle`, but returns `result` as soon as the upstream stream headers
   * are ready while keeping the handle's token absorption and keychain lock active
   * until `completed` settles.
   */
  async withStreamHandle<T>(
    account: AccountConfig | AccountRuntime,
    fn: (
      handle: ManagedLsHandle,
      entry: AgyVaultAccountData,
    ) => Promise<{ result: T; completed: Promise<void> }>,
  ): Promise<T> {
    const { result, cleanupDone } = await this.runWithHandleLifetime(account, fn);
    void cleanupDone.catch(() => undefined);
    return result;
  }

  private async runWithHandleLifetime<T>(
    account: AccountConfig | AccountRuntime,
    fn: (
      handle: ManagedLsHandle,
      entry: AgyVaultAccountData,
    ) => Promise<{ result: T; completed: Promise<void> }>,
  ): Promise<{ result: T; cleanupDone: Promise<void> }> {
    const entry = await this.resolveVaultEntry(account);
    const mode = resolveAgyAuthMode();
    if (mode === "keychain") {
      return this.withKeychainHandleLifetime(entry, fn);
    }
    return this.withIsolatedFileHandleLifetime(entry, fn);
  }

  private async withIsolatedFileHandleLifetime<T>(
    entry: AgyVaultAccountData,
    fn: (
      handle: ManagedLsHandle,
      entry: AgyVaultAccountData,
    ) => Promise<{ result: T; completed: Promise<void> }>,
  ): Promise<{ result: T; cleanupDone: Promise<void> }> {
    this.ensureReaper();
    const handle = await this.getOrSpawnIsolatedWorker(entry);
    handle.inFlight++;
    handle.lastUsedAt = Date.now();
    let decremented = false;
    const releaseInFlight = () => {
      if (!decremented) {
        decremented = true;
        handle.inFlight = Math.max(0, handle.inFlight - 1);
        handle.lastUsedAt = Date.now();
      }
    };
    const finalize = async (completed: Promise<void>): Promise<void> => {
      try {
        await completed;
      } finally {
        releaseInFlight();
        if (handle.geminiDir) {
          const updated = await readIsolatedTokenFile(handle.geminiDir).catch(() => null);
          if (updated) {
            await this.vault.absorbRefreshedCredential(entry.sub, updated).catch(() => undefined);
          }
        }
        if (handle.inFlight === 0) {
          if (handle.retired) {
            await handle.kill().catch(() => undefined);
          }
          await this.evictExcessIdleWorkers().catch(() => undefined);
        }
      }
    };
    try {
      const { result, completed } = await fn(handle, entry);
      const cleanupDone = finalize(completed);
      return { result, cleanupDone };
    } catch (err) {
      await finalize(Promise.resolve());
      throw err;
    }
  }

  private async getOrSpawnIsolatedWorker(
    entry: AgyVaultAccountData,
  ): Promise<ManagedLsHandle> {
    const existing = this.workers.get(entry.sub);
    if (existing && !existing.exited) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    if (existing) {
      this.workers.delete(entry.sub);
    }

    const inflight = this.inflightStarts.get(entry.sub);
    if (inflight) return inflight;

    const startPromise = (async () => {
      let binaryPath = resolveLanguageServerBinary();
      if (!binaryPath) {
        binaryPath = (
          await ensureAgyBinaries({ requireLanguageServer: true, requireAgy: false })
        ).languageServerPath;
      }
      if (!binaryPath) {
        throw new Error(
          "Antigravity.app language_server binary not found. Install Antigravity.app or set ANTIGRAVITY_AGY_LS_BIN.",
        );
      }
      await this.evictIfFull();
      const { homeDir, geminiDir } = await this.vault.prepareIsolatedGeminiDir(entry.sub);
      lsLogger.log(
        "info",
        `Starting isolated language_server for ${entry.email ?? entry.sub}`,
      );
      const handle = await spawnLanguageServerProcess({
        binaryPath,
        accountId: entry.sub,
        homeDir,
        geminiDir,
        forceFileStorage: true,
      });
      void handle.exitPromise.then(() => {
        if (this.workers.get(entry.sub) === handle) {
          this.workers.delete(entry.sub);
        }
      });
      this.workers.set(entry.sub, handle);
      return handle;
    })().finally(() => {
      if (this.inflightStarts.get(entry.sub) === startPromise) {
        this.inflightStarts.delete(entry.sub);
      }
    });

    this.inflightStarts.set(entry.sub, startPromise);
    return startPromise;
  }

  private getMaxWorkers(): number {
    return Math.max(
      1,
      Number.parseInt(process.env.ANTIGRAVITY_AGY_MAX_WORKERS || "", 10) ||
        DEFAULT_MAX_WORKERS,
    );
  }

  private async evictIdleWorkersDownTo(limit: number): Promise<void> {
    for (const [id, handle] of this.workers.entries()) {
      if (handle.exited) {
        this.workers.delete(id);
      }
    }
    while (this.workers.size > limit) {
      let oldestId: string | null = null;
      let oldestAt = Infinity;
      for (const [id, handle] of this.workers.entries()) {
        if (handle.inFlight > 0) continue;
        if (handle.lastUsedAt < oldestAt) {
          oldestAt = handle.lastUsedAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      const victim = this.workers.get(oldestId);
      this.workers.delete(oldestId);
      if (victim) {
        await victim.kill().catch(() => undefined);
      }
    }
  }

  private async evictIfFull(): Promise<void> {
    await this.evictIdleWorkersDownTo(Math.max(0, this.getMaxWorkers() - 1));
  }

  private async evictExcessIdleWorkers(): Promise<void> {
    await this.evictIdleWorkersDownTo(this.getMaxWorkers());
  }

  private async withKeychainHandleLifetime<T>(
    entry: AgyVaultAccountData,
    fn: (
      handle: ManagedLsHandle,
      entry: AgyVaultAccountData,
    ) => Promise<{ result: T; completed: Promise<void> }>,
  ): Promise<{ result: T; cleanupDone: Promise<void> }> {
    const prev = this.keychainLock;
    let release!: () => void;
    this.keychainLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    const releaseOnce = (() => {
      let released = false;
      return () => {
        if (!released) {
          released = true;
          release();
        }
      };
    })();
    try {
      this.ensureReaper();
      if (
        this.keychainHandle &&
        !this.keychainHandle.exited &&
        this.keychainHandle.accountId !== entry.sub
      ) {
        await this.keychainHandle.kill().catch(() => undefined);
        this.keychainHandle = null;
      }

      if (!this.keychainHandle || this.keychainHandle.exited) {
        await this.vault.switchKeychainTo(entry.sub);
        let binaryPath = resolveLanguageServerBinary();
        if (!binaryPath) {
          binaryPath = (
            await ensureAgyBinaries({ requireLanguageServer: true, requireAgy: false })
          ).languageServerPath;
        }
        if (!binaryPath) {
          throw new Error(
            "Antigravity.app language_server binary not found. Install Antigravity.app or set ANTIGRAVITY_AGY_LS_BIN.",
          );
        }
        this.keychainHandle = await spawnLanguageServerProcess({
          binaryPath,
          accountId: entry.sub,
          forceFileStorage: false,
        });
      }
      const handle = this.keychainHandle;
      handle.inFlight++;
      handle.lastUsedAt = Date.now();
      let decremented = false;
      const releaseInFlight = () => {
        if (!decremented) {
          decremented = true;
          handle.inFlight = Math.max(0, handle.inFlight - 1);
          handle.lastUsedAt = Date.now();
        }
      };

      const finalize = async (completed: Promise<void>): Promise<void> => {
        try {
          await completed;
        } finally {
          releaseInFlight();
          // Sync any token renewal performed by language_server in keychain back into vault
          try {
            const store = new SystemKeychainStore({
              service: KEYCHAIN_SERVICE,
              account: KEYCHAIN_ACCOUNT,
            });
            const raw = await store.read();
            if (raw) {
              await this.vault.absorbRefreshedCredential(entry.sub, decodeAgyCredential(raw));
            }
          } catch {
            // best-effort sync
          }
          releaseOnce();
        }
      };

      try {
        const { result, completed } = await fn(handle, entry);
        const cleanupDone = finalize(completed);
        return { result, cleanupDone };
      } catch (err) {
        releaseInFlight();
        throw err;
      }
    } catch (err) {
      releaseOnce();
      throw err;
    }
  }

  async shutdownAll(): Promise<void> {
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }
    const handles: ManagedLsHandle[] = [...this.workers.values()];
    this.workers.clear();
    if (this.keychainHandle) {
      handles.push(this.keychainHandle);
      this.keychainHandle = null;
    }
    await Promise.all(handles.map((h) => h.kill().catch(() => undefined)));
  }
}

let defaultManager: AgyLanguageServerManager | null = null;

export function getAgyLanguageServerManager(): AgyLanguageServerManager {
  if (!defaultManager) {
    defaultManager = new AgyLanguageServerManager();
  }
  return defaultManager;
}

export async function shutdownAllAgyLanguageServers(): Promise<void> {
  if (!defaultManager) return;
  await defaultManager.shutdownAll();
}
