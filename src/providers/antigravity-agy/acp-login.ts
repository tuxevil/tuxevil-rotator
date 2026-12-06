// Official login delegation via `agy acp --login`.
// Mirrors cc-switch's agy_account/acp_login.rs:
// - Never holds Google OAuth client secrets or spoofs User-Agent
// - Validates Google OAuth URL printed by `agy acp --login`
// - Validates pasted code or callback URL against redirect_uri + state
// - Strips SSH_* and AGY_CLI_FORCE_FILE_TOKEN_STORAGE so `agy` writes to OS keychain
// - Restores prior OS keychain entry if login is cancelled or fails while empty

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { rotatorEnv } from "../../env.js";
import { decodeAgyCredential, STANDALONE_TOKEN_FILENAME } from "./keychain.js";
import type { AgyAccountVault, AgyVaultAccountData } from "./vault.js";

export const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";
const MAX_AUTHORIZATION_URL_LEN = 16_384;
const MAX_STATE_LEN = 512;
const MAX_CODE_LEN = 2_048;
const LINK_WAIT_MS = 30_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

export interface ParsedAuthUrl {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
}

export function findAgyBinary(): string | null {
  const override = rotatorEnv("AGY_CLI_BIN") || process.env.ANTIGRAVITY_AGY_CLI_BIN?.trim();
  if (override && existsSync(override)) return override;

  const candidates =
    process.platform === "win32"
      ? ["agy.exe", "agy.cmd", "antigravity.exe"]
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
  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd"] : ["agy", "antigravity"];
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const name of names) {
      const full = `${dir}/${name}`;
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

  const child = spawn(bin, ["acp", "--login"], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  let killed = false;
  const cleanup = (): void => {
    if (!killed && child.exitCode === null && child.signalCode === null) {
      killed = true;
      child.kill("SIGTERM");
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
): Promise<void> {
  const validated = validateLoginResponse(parsedUrl, rawResponse);
  if (!validated) {
    throw new Error(
      "Invalid authorization code or callback URL (must match the sign-in state and redirect URI).",
    );
  }

  child.stdin.write(`${validated}\n`, "utf8");
  child.stdin.end();

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for `agy acp --login` to finish."));
    }, timeoutMs);

    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`agy acp --login failed with exit code ${String(code)}`));
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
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
        await submitAgyLoginCode(
          childRef.child,
          childRef.parsedUrl,
          rawResponse,
          options?.timeoutMs ?? LOGIN_TIMEOUT_MS,
          childRef.cleanup,
        );
        const tokenPath = join(tempHome, ".gemini", STANDALONE_TOKEN_FILENAME);
        const raw = await readFile(tokenPath, "utf8");
        const credential = decodeAgyCredential(raw);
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
  const { restore } = await vault.prepareKeychainForLogin({ clearKeychain: true });
  let cleanupChild: (() => void) | undefined;

  try {
    const { child, parsedUrl, cleanup } = await spawnAgyLoginProcess({
      agyBin: options?.agyBin,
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
