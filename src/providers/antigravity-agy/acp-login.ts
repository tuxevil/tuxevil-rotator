// Official login delegation via `agy acp --login`.
// Mirrors cc-switch's agy_account/acp_login.rs:
// - Never holds Google OAuth client secrets or spoofs User-Agent
// - Validates Google OAuth URL printed by `agy acp --login`
// - Validates pasted code or callback URL against redirect_uri + state
// - Strips SSH_* and AGY_CLI_FORCE_FILE_TOKEN_STORAGE so `agy` writes to OS keychain
// - Restores prior OS keychain entry if login is cancelled or fails while empty

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { rotatorEnv } from "../../env.js";
import { getConfigDir } from "../../paths.js";
import { liveEmailOf } from "./identity.js";
import { decodeAgyCredential, STANDALONE_TOKEN_FILENAME } from "./keychain.js";
import type { AgyAccountVault, AgyVaultAccountData } from "./vault.js";

export const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";
const MAX_AUTHORIZATION_URL_LEN = 16_384;
const MAX_STATE_LEN = 512;
const MAX_CODE_LEN = 2_048;
const HELP_TIMEOUT_MS = 15_000;
const LINK_WAIT_MS = 30_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

const BROWSER_SHIM_DIRNAME = "agy-no-browser";
const NOOP_OPENER_SCRIPT = "#!/bin/sh\nexit 0\n";

interface ProbeCacheEntry {
  mtimeMs: number;
  size: number;
  supported: boolean;
}
const acpLoginSupportCache = new Map<string, ProbeCacheEntry>();

function killProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, "SIGTERM");
      return;
    } catch {
      // Fall back to direct child kill
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Process already gone
  }
}

/**
 * Prevent `agy acp --login` from popping open duplicate OS browser tabs via `open` / `xdg-open`
 * (or `rundll32` on Windows), leaving URL opening strictly under UI/caller control.
 * Mirrors cc-switch `agy_account/acp_login.rs::apply_browser_suppression`.
 */
export function applyBrowserSuppression(
  env: NodeJS.ProcessEnv,
  bin: string,
  dataDir: string = getConfigDir(),
): void {
  if (process.platform === "win32") {
    if (bin.toLowerCase().endsWith(".exe")) {
      env.PATH = "";
    }
    return;
  }

  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const currentPath = env.PATH ?? process.env.PATH ?? "";
  try {
    const shimDir = join(dataDir, BROWSER_SHIM_DIRNAME);
    mkdirSync(shimDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(shimDir, 0o700);
    } catch {
      // ignore on permissive fs
    }

    const scriptPath = join(shimDir, opener);
    let alreadyValid = false;
    try {
      const stat = lstatSync(scriptPath);
      if (stat.isFile() && (stat.mode & 0o777) === 0o700) {
        alreadyValid = readFileSync(scriptPath, "utf8") === NOOP_OPENER_SCRIPT;
      }
    } catch {
      alreadyValid = false;
    }

    if (!alreadyValid) {
      const tmpPath = join(shimDir, `.${opener}.${process.pid}.${randomUUID()}.tmp`);
      try {
        writeFileSync(tmpPath, NOOP_OPENER_SCRIPT, { encoding: "utf8", mode: 0o700, flag: "wx" });
        chmodSync(tmpPath, 0o700);
        renameSync(tmpPath, scriptPath);
      } catch (err) {
        rmSync(tmpPath, { force: true });
        throw err;
      }
    }

    accessSync(scriptPath, fsConstants.X_OK);
    const parts = currentPath.split(":").filter((dir) => dir.length > 0 && dir !== shimDir);
    env.PATH = [shimDir, ...parts].join(":");
    return;
  } catch {
    // If dataDir is mounted `noexec` or unwritable, filter opener dirs out of PATH instead.
  }

  const kept = currentPath
    .split(":")
    .filter((dir) => dir.startsWith("/") && !existsSync(join(dir, opener)));
  env.PATH = kept.join(":");
}

/**
 * Probe whether `agy` supports `acp --login` (`agy acp --help` contains `--login`).
 * Cached per binary `(mtimeMs, size)`. Mirrors cc-switch `supports_acp_login`.
 */
export async function supportsAcpLogin(binPath?: string): Promise<boolean> {
  const bin = binPath ?? findAgyBinary();
  if (!bin || !existsSync(bin)) return false;

  let fingerprint: { mtimeMs: number; size: number } | null = null;
  try {
    const st = lstatSync(bin);
    fingerprint = { mtimeMs: st.mtimeMs, size: st.size };
    const cached = acpLoginSupportCache.get(bin);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.supported;
    }
  } catch {
    // proceed uncached
  }

  const env: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_GEMINI_BASE_URL;

  const supported = await new Promise<boolean>((resolve) => {
    let settled = false;
    const child = spawn(bin, ["acp", "--help"], {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: homedir(),
      detached: process.platform !== "win32",
      env,
    });
    const chunks: string[] = [];
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => chunks.push(d));
    child.stderr.on("data", (d: string) => chunks.push(d));

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      resolve(false);
    }, HELP_TIMEOUT_MS);

    child.once("error", () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve(false);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve(code === 0 && chunks.join("").includes("--login"));
    });
  });

  if (fingerprint) {
    acpLoginSupportCache.set(bin, {
      mtimeMs: fingerprint.mtimeMs,
      size: fingerprint.size,
      supported,
    });
  }
  return supported;
}

export interface ParsedAuthUrl {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
}

export function findAgyBinary(): string | null {
  const override = rotatorEnv("AGY_CLI_BIN") || process.env.ANTIGRAVITY_AGY_CLI_BIN?.trim();
  if (override && existsSync(override)) return override;

  const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const candidates =
    process.platform === "win32"
      ? [
          join(localAppData, "agy", "bin", "agy.exe"),
          join(localAppData, "Programs", "Antigravity", "bin", "agy.cmd"),
        ]
      : [
          join(homedir(), ".local", "bin", "agy"),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
          "/usr/bin/agy",
        ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  const pathDirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  const names =
    process.platform === "win32"
      ? ["agy.exe", "agy.cmd", "antigravity.exe"]
      : ["agy", "antigravity"];
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const name of names) {
      const full = join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/**
 * Strictly validate the Google OAuth URL printed by `agy acp --login`.
 */
export function parseAuthorizationUrl(line: string): ParsedAuthUrl | null {
  const trimmed = line.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_AUTHORIZATION_URL_LEN ||
    /\s/.test(trimmed)
  ) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (
    url.protocol !== "https:" ||
    url.hostname !== "accounts.google.com" ||
    url.port !== "" ||
    url.pathname !== "/o/oauth2/auth" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return null;
  }

  let state: string | null = null;
  let stateCount = 0;
  let redirectUri: string | null = null;
  let redirectCount = 0;
  let responseType: string | null = null;
  let responseTypeCount = 0;

  for (const [key, value] of url.searchParams.entries()) {
    if (key === "state") {
      stateCount++;
      state = value;
    } else if (key === "redirect_uri") {
      redirectCount++;
      redirectUri = value;
    } else if (key === "response_type") {
      responseTypeCount++;
      responseType = value;
    }
  }

  if (stateCount !== 1 || redirectCount !== 1 || responseTypeCount !== 1) {
    return null;
  }
  if (responseType !== "code") return null;
  if (redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI) return null;
  if (!state || state.length > MAX_STATE_LEN || /\s/.test(state)) {
    return null;
  }

  return {
    authorizationUrl: trimmed,
    redirectUri,
    state,
  };
}

/**
 * Validate either a clean authorization code or the full oauth-callback URL
 * matching the pending login's `redirectUri` and `state`.
 */
export function validateLoginResponse(
  pending: ParsedAuthUrl,
  raw: string,
): string | null {
  const value = raw.trim();
  if (
    value.length > 0 &&
    value.length <= MAX_CODE_LEN &&
    /^[A-Za-z0-9_./~-]+$/.test(value)
  ) {
    return value;
  }

  if (
    !value ||
    value.length > MAX_AUTHORIZATION_URL_LEN ||
    /\s/.test(value)
  ) {
    return null;
  }

  let url: URL;
  let expected: URL;
  try {
    url = new URL(value);
    expected = new URL(pending.redirectUri);
  } catch {
    return null;
  }

  if (
    url.protocol !== expected.protocol ||
    url.hostname !== expected.hostname ||
    url.port !== expected.port ||
    url.pathname !== expected.pathname ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return null;
  }

  let state: string | null = null;
  let stateCount = 0;
  let code: string | null = null;
  let codeCount = 0;

  for (const [key, paramVal] of url.searchParams.entries()) {
    if (key === "state") {
      stateCount++;
      state = paramVal;
    } else if (key === "code") {
      codeCount++;
      code = paramVal;
    }
  }

  if (stateCount !== 1 || codeCount !== 1) return null;
  if (state !== pending.state) return null;
  if (!code) return null;

  return value;
}

export interface AgyAcpSession {
  authorizationUrl: string;
  parsedUrl: ParsedAuthUrl;
  complete(rawResponse: string, vault: AgyAccountVault): Promise<AgyVaultAccountData>;
  abort(): Promise<void>;
}

async function spawnAgyLoginProcess(options?: {
  agyBin?: string;
  homeDir?: string;
  dataDir?: string;
  fileTokenStorage?: boolean;
}): Promise<{
  child: ChildProcessWithoutNullStreams;
  parsedUrl: ParsedAuthUrl;
  cleanup: () => void;
}> {
  const bin = options?.agyBin ?? findAgyBinary();
  if (!bin) {
    throw new Error(
      "Could not find the `agy` CLI binary. Install Antigravity CLI or set ANTIGRAVITY_AGY_CLI_BIN, or import `cc-switch` agy_accounts.json.",
    );
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_GEMINI_BASE_URL;
  delete env.SSH_CONNECTION;
  delete env.SSH_CLIENT;
  delete env.SSH_TTY;
  if (options?.homeDir) {
    env.HOME = options.homeDir;
  }
  if (options?.fileTokenStorage) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  } else {
    delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  applyBrowserSuppression(env, bin, options?.dataDir);

  const child = spawn(bin, ["acp", "--login"], {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: options?.homeDir ?? homedir(),
    detached: process.platform !== "win32",
    env,
  });

  let killed = false;
  const cleanup = (): void => {
    if (!killed) {
      killed = true;
      killProcessTree(child);
    }
  };

  try {
    const parsedUrl = await new Promise<ParsedAuthUrl>((resolve, reject) => {
      const rl = createInterface({ input: child.stdout });
      const timer = setTimeout(() => {
        rl.close();
        reject(new Error("Timed out waiting for `agy acp --login` authorization URL."));
      }, LINK_WAIT_MS);

      const onExit = (code: number | null) => {
        clearTimeout(timer);
        rl.close();
        reject(new Error(`agy acp --login exited before emitting authorization URL (code=${code})`));
      };
      child.once("exit", onExit);
      child.once("error", (err) => {
        clearTimeout(timer);
        rl.close();
        reject(err);
      });

      rl.on("line", (line) => {
        const parsed = parseAuthorizationUrl(line);
        if (parsed) {
          clearTimeout(timer);
          child.removeListener("exit", onExit);
          rl.close();
          resolve(parsed);
        }
      });
    });

    // Drain remaining stdout/stderr so child never blocks on pipe backpressure.
    child.stdout.resume();
    child.stderr.resume();
    return { child, parsedUrl, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

async function submitAgyLoginCode(
  child: ChildProcessWithoutNullStreams,
  parsedUrl: ParsedAuthUrl,
  rawResponse: string,
  timeoutMs: number,
  cleanup: () => void,
): Promise<string> {
  const validated = validateLoginResponse(parsedUrl, rawResponse);
  if (!validated) {
    throw new Error(
      "Invalid authorization code or callback URL (must match the sign-in state and redirect URI).",
    );
  }

  if (child.exitCode !== null || child.signalCode !== null || child.killed) {
    throw new Error(
      `agy acp --login exited before receiving the authorization code (exit=${String(child.exitCode)}, signal=${String(child.signalCode)}).`,
    );
  }

  let stdoutTail = "";
  let stderrTail = "";
  const appendTail = (prev: string, chunk: Buffer | string): string => {
    const next = prev + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    return next.length > 8_192 ? next.slice(-8_192) : next;
  };
  const onStdout = (chunk: Buffer) => {
    stdoutTail = appendTail(stdoutTail, chunk);
  };
  const onStderr = (chunk: Buffer) => {
    stderrTail = appendTail(stderrTail, chunk);
  };
  child.stdout.on("data", onStdout);
  child.stderr.on("data", onStderr);

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("exit", onExit);
        child.off("error", onChildError);
        child.stdin.off("error", onStdinError);
        if (err) reject(err);
        else resolve();
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (code === 0) {
          finish();
        } else {
          const detail = (stderrTail || stdoutTail).trim().split(/\r?\n/).slice(-3).join(" | ");
          finish(
            new Error(
              `agy acp --login failed with exit code ${String(code ?? signal)}${detail ? `: ${detail}` : ""}`,
            ),
          );
        }
      };

      const onChildError = (err: Error) => {
        finish(err);
      };

      const onStdinError = (err: NodeJS.ErrnoException) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          onExit(child.exitCode, child.signalCode);
          return;
        }
        finish(
          new Error(
            `Failed writing authorization code to agy acp --login stdin (${err.code || err.message})`,
          ),
        );
      };

      const timer = setTimeout(() => {
        cleanup();
        finish(new Error("Timed out waiting for `agy acp --login` to finish."));
      }, timeoutMs);

      child.once("exit", onExit);
      child.once("error", onChildError);
      child.stdin.on("error", onStdinError);

      if (child.exitCode !== null || child.signalCode !== null) {
        onExit(child.exitCode, child.signalCode);
        return;
      }

      if (child.stdin.destroyed || !child.stdin.writable) {
        finish(new Error("agy acp --login stdin is closed; start a new sign-in session."));
        return;
      }

      child.stdin.write(`${validated}\n`, "utf8");
      child.stdin.end();
    });
    return stdoutTail;
  } finally {
    child.stdout.off("data", onStdout);
    child.stderr.off("data", onStderr);
  }
}

const KNOWN_AGY_TOKEN_RELATIVE_PATHS: ReadonlyArray<readonly string[]> = [
  // agy >= 1.5 CLI (`cli/acp/auth.NewBackendTokenStore` / `cliFileTokenStorage`)
  [".gemini", "antigravity-cli", "antigravity-oauth-token"],
  [".gemini", "antigravity-cli", "jetski-cli-oauth-token"],
  [".gemini", "antigravity-cli", "jetski-oauth-token"],
  // Desktop / `codeassistclient.DefaultTokenFilePath` fallback
  [".gemini", STANDALONE_TOKEN_FILENAME],
];

async function listGeminiTreeNames(dir: string, prefix = "", depth = 0): Promise<string[]> {
  if (depth > 2) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listGeminiTreeNames(join(dir, entry.name), rel, depth + 1)));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

async function readAgyTokenFromHome(homeDir: string): Promise<{ path: string; raw: string }> {
  const candidates = KNOWN_AGY_TOKEN_RELATIVE_PATHS.map((parts) => join(homeDir, ...parts));

  const geminiDir = join(homeDir, ".gemini");
  const discovered = await listGeminiTreeNames(geminiDir);
  for (const rel of discovered) {
    if (rel.endsWith("-oauth-token")) {
      const fullPath = join(geminiDir, rel);
      if (!candidates.includes(fullPath)) {
        candidates.push(fullPath);
      }
    }
  }

  for (const candidate of candidates) {
    try {
      const raw = await readFile(candidate, "utf8");
      if (raw.trim().length > 0) {
        return { path: candidate, raw };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        continue;
      }
      throw err;
    }
  }

  const foundSummary = discovered.length > 0 ? discovered.join(", ") : "(none)";
  throw new Error(
    `agy acp --login completed, but no saved OAuth token file was found under ${geminiDir}. Discovered files: ${foundSummary}`,
  );
}

function normalizeAgyLoginCredential(
  raw: string,
  stdoutText?: string,
): Record<string, unknown> {
  const parsed = decodeAgyCredential(raw);
  let normalized: Record<string, unknown>;

  // cliFileTokenStorage writes `StoredToken` (`{ token: { access_token, refresh_token, ... }, id_token_email }`),
  // while `decodeStoredToken` also accepts a bare `oauth2.Token` (`{ access_token, refresh_token, ... }`).
  if (
    (typeof parsed.token !== "object" || parsed.token === null) &&
    (typeof parsed.refresh_token === "string" || typeof parsed.access_token === "string")
  ) {
    normalized = { token: parsed };
  } else {
    normalized = { ...parsed };
  }

  if (!liveEmailOf(normalized) && stdoutText) {
    const match = /(?:Logged in|Already authenticated) as\s+([^\s<>]+@[^\s<>]+)/i.exec(
      stdoutText,
    );
    const email = match?.[1]?.replace(/\.+$/, "").trim();
    if (email) {
      normalized.id_token_email = email;
    }
  }

  return normalized;
}

/**
 * Start a headless `agy acp --login` session in an isolated temporary HOME
 * using file-backed token storage, suitable for browser/dashboard onboarding.
 */
export async function startAgyAcpSession(options?: {
  agyBin?: string;
  timeoutMs?: number;
}): Promise<AgyAcpSession> {
  const tempHome = await mkdtemp(join(tmpdir(), "rotator-agy-login-"));
  let cleaned = false;
  let childRef: {
    child: ChildProcessWithoutNullStreams;
    parsedUrl: ParsedAuthUrl;
    cleanup: () => void;
  };
  try {
    childRef = await spawnAgyLoginProcess({
      agyBin: options?.agyBin,
      homeDir: tempHome,
      fileTokenStorage: true,
    });
  } catch (err) {
    await rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  const cleanupTemp = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    childRef.cleanup();
    await rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
  };

  return {
    authorizationUrl: childRef.parsedUrl.authorizationUrl,
    parsedUrl: childRef.parsedUrl,
    async complete(rawResponse: string, vault: AgyAccountVault): Promise<AgyVaultAccountData> {
      try {
        const stdoutText = await submitAgyLoginCode(
          childRef.child,
          childRef.parsedUrl,
          rawResponse,
          options?.timeoutMs ?? LOGIN_TIMEOUT_MS,
          childRef.cleanup,
        );
        const { raw } = await readAgyTokenFromHome(tempHome);
        const credential = normalizeAgyLoginCredential(raw, stdoutText);
        return await vault.absorbCredential(credential);
      } finally {
        await cleanupTemp();
      }
    },
    abort: cleanupTemp,
  };
}

export async function runAcpLogin(
  vault: AgyAccountVault,
  options?: {
    agyBin?: string;
    promptUser?: (authUrl: string) => Promise<string>;
    timeoutMs?: number;
  },
): Promise<AgyVaultAccountData> {
  // Match cc-switch `start_login_acp`: stash/refresh live keychain before starting
  // without wiping the active keychain entry up front; restore only if empty on failure.
  const { restore } = await vault.prepareKeychainForLogin({ clearKeychain: false });
  let cleanupChild: (() => void) | undefined;

  try {
    const { child, parsedUrl, cleanup } = await spawnAgyLoginProcess({
      agyBin: options?.agyBin,
      dataDir: vault.getDataDir(),
    });
    cleanupChild = cleanup;

    const rawResponse = options?.promptUser
      ? await options.promptUser(parsedUrl.authorizationUrl)
      : await defaultTerminalPrompt(parsedUrl.authorizationUrl);

    await submitAgyLoginCode(
      child,
      parsedUrl,
      rawResponse,
      options?.timeoutMs ?? LOGIN_TIMEOUT_MS,
      cleanup,
    );

    return await vault.finalizeLiveKeychainLogin();
  } catch (err) {
    cleanupChild?.();
    await vault.restoreKeychainIfEmpty(restore).catch(() => undefined);
    throw err;
  }
}

async function defaultTerminalPrompt(authUrl: string): Promise<string> {
  console.log();
  console.log("  Open the following Google OAuth URL in your browser to sign in with Antigravity:");
  console.log();
  console.log(`    ${authUrl}`);
  console.log();
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await new Promise<string>((resolve) => {
      rl.question("  Paste the authorization code or full callback URL: ", (answer) => {
        resolve(answer);
      });
    });
  } finally {
    rl.close();
  }
}
