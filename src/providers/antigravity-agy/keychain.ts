// Antigravity native credential storage: OS keychain (go-keyring format:
// service "gemini", account "antigravity"), Desktop fallback file
// (~/.gemini/jetski-standalone-oauth-token), Desktop credential-user-scope cache,
// and isolated per-account token files for concurrent language_server workers.

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { parseIdTokenClaims } from "./identity.js";

const execFileAsync = promisify(execFile);

export const GO_KEYRING_PREFIX = "go-keyring-base64:";
export const STANDALONE_TOKEN_FILENAME = "jetski-standalone-oauth-token";
export const DESKTOP_CREDENTIAL_SCOPE_FILENAME = "credential-user-scope";
export const WINCRED_BLOB_LIMIT = 2560;
export const KEYCHAIN_SERVICE = "gemini";
export const KEYCHAIN_ACCOUNT = "antigravity";

const MACOS_SECURITY_BIN = "/usr/bin/security";
const MACOS_NOT_FOUND_EXIT = 44;
const MACOS_INTERACTIVE_LINE_LIMIT = 4000;

export interface AgyLoginStore {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  delete(): Promise<void>;
  writeCredential(credential: Record<string, unknown>): Promise<void>;
  syncFallback(credential: Record<string, unknown>): Promise<void>;
}

export function isKeychainSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

export function defaultDesktopUserDataDir(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (platform === "win32") {
    const appdata = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appdata, "Antigravity");
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Antigravity");
  }
  if (platform === "linux") {
    const xdg = env.XDG_CONFIG_HOME?.trim();
    const base = xdg && xdg.startsWith("/") ? xdg : join(home, ".config");
    return join(base, "Antigravity");
  }
  return null;
}

export async function clearDesktopUserScopeIn(dir: string): Promise<void> {
  const scopePath = join(dir, DESKTOP_CREDENTIAL_SCOPE_FILENAME);
  try {
    await rm(scopePath);
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw new Error(
      `Failed to clear Antigravity Desktop credential cache (${scopePath}): ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  }
}

export function decodeAgyCredential(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  let jsonText: string;
  if (trimmed.startsWith(GO_KEYRING_PREFIX)) {
    const encoded = trimmed.slice(GO_KEYRING_PREFIX.length);
    const bytes = Buffer.from(encoded, "base64");
    // Validate base64 round-trip on non-empty input
    if (encoded.length > 0 && bytes.length === 0) {
      throw new Error("Antigravity sign-in data is not valid base64");
    }
    jsonText = bytes.toString("utf8");
  } else {
    jsonText = trimmed;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error("Antigravity sign-in data is not valid JSON", { cause: err });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Antigravity sign-in data is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function encodeAgyCredential(
  credential: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "linux") {
    return JSON.stringify(credential);
  }
  if (platform === "win32") {
    return encodeBareWindowsCredential(credential);
  }
  const json = JSON.stringify(credential);
  return `${GO_KEYRING_PREFIX}${Buffer.from(json, "utf8").toString("base64")}`;
}

function encodeBareWindowsCredential(credential: Record<string, unknown>): string {
  const fullJson = JSON.stringify(credential);
  if (Buffer.byteLength(fullJson, "utf8") <= WINCRED_BLOB_LIMIT) {
    return fullJson;
  }
  const slim: Record<string, unknown> = { ...credential };
  if (typeof slim.id_token === "string") {
    const idToken = slim.id_token;
    delete slim.id_token;
    const email = parseIdTokenClaims(idToken)?.email;
    if (email && slim.id_token_email === undefined) {
      slim.id_token_email = email;
    }
  }
  const slimJson = JSON.stringify(slim);
  if (Buffer.byteLength(slimJson, "utf8") <= WINCRED_BLOB_LIMIT) {
    return slimJson;
  }
  throw new Error(
    "This account's sign-in data exceeds the Windows Credential Manager size limit (2560 bytes).",
  );
}

export async function atomicWritePrivate(filePath: string, contents: string | Buffer): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, contents, { mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => undefined);
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Sync `~/.gemini/jetski-standalone-oauth-token` only when it already exists.
 * Mirrors cc-switch `AgyLogin::sync_fallback`.
 */
export async function syncFallbackTokenFile(
  filePath: string,
  credential: Record<string, unknown>,
): Promise<void> {
  try {
    await lstat(filePath);
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw new Error(
      `Failed to inspect fallback token file (${filePath}): ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  }
  await atomicWritePrivate(filePath, JSON.stringify(credential));
}

export async function writeIsolatedTokenFile(
  geminiDir: string,
  credential: Record<string, unknown>,
): Promise<string> {
  await mkdir(geminiDir, { recursive: true, mode: 0o700 });
  await chmod(geminiDir, 0o700).catch(() => undefined);
  const filePath = join(geminiDir, STANDALONE_TOKEN_FILENAME);
  await atomicWritePrivate(filePath, JSON.stringify(credential));
  return filePath;
}

export async function readIsolatedTokenFile(
  geminiDir: string,
): Promise<Record<string, unknown> | null> {
  const filePath = join(geminiDir, STANDALONE_TOKEN_FILENAME);
  try {
    const raw = await readFile(filePath, "utf8");
    return decodeAgyCredential(raw);
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function macosKeychainRead(service: string, account: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      MACOS_SECURITY_BIN,
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { encoding: "utf8", timeout: 10_000 },
    );
    const trimmed = stdout.replace(/[\r\n]+$/, "");
    return trimmed.length > 0 ? trimmed : null;
  } catch (err) {
    const code = (err as { code?: number | string }).code;
    if (code === MACOS_NOT_FOUND_EXIT) {
      return null;
    }
    throw new Error(
      `Failed to read Antigravity keychain item (security exit=${String(code ?? "unknown")})`,
      { cause: err },
    );
  }
}

async function macosKeychainWrite(service: string, account: string, value: string): Promise<void> {
  if (!value || !/^[A-Za-z0-9+/=:-]+$/.test(value)) {
    throw new Error("Antigravity keychain value contains unsupported characters");
  }
  const line = `add-generic-password -U -s ${service} -a ${account} -w "${value}"\n`;
  if (Buffer.byteLength(line, "utf8") <= MACOS_INTERACTIVE_LINE_LIMIT) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(MACOS_SECURITY_BIN, ["-i"], {
        stdio: ["pipe", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (err) => {
        reject(new Error(`Failed to spawn security -i: ${err.message}`, { cause: err }));
      });
      child.on("close", (code) => {
        if (code !== 0 || stderr.trim().length > 0) {
          reject(
            new Error(
              `Failed to write Antigravity keychain item (security exit=${String(code)})`,
            ),
          );
          return;
        }
        resolve();
      });
      child.stdin.end(line, "utf8");
    });
    return;
  }

  const { stderr } = await execFileAsync(
    MACOS_SECURITY_BIN,
    ["add-generic-password", "-U", "-s", service, "-a", account, "-w", value],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (stderr.trim().length > 0) {
    throw new Error("Failed to write Antigravity keychain item");
  }
}

async function macosKeychainDelete(service: string, account: string): Promise<void> {
  try {
    await execFileAsync(
      MACOS_SECURITY_BIN,
      ["delete-generic-password", "-s", service, "-a", account],
      { encoding: "utf8", timeout: 10_000 },
    );
  } catch (err) {
    const code = (err as { code?: number | string }).code;
    if (code === MACOS_NOT_FOUND_EXIT) {
      return;
    }
    throw new Error(
      `Failed to delete Antigravity keychain item (security exit=${String(code ?? "unknown")})`,
      { cause: err },
    );
  }
}

async function linuxKeychainRead(service: string, account: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "secret-tool",
      ["lookup", "service", service, "username", account],
      { encoding: "utf8", timeout: 10_000 },
    );
    const trimmed = stdout.replace(/[\r\n]+$/, "");
    return trimmed.length > 0 ? trimmed : null;
  } catch (err) {
    const code = (err as { code?: number | string }).code;
    if (code === 1) return null;
    throw new Error(`Failed to read Secret Service entry: ${String(code ?? err)}`, { cause: err });
  }
}

async function linuxKeychainWrite(service: string, account: string, value: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "secret-tool",
      ["store", "--label=Antigravity", "service", service, "username", account],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Failed to write Secret Service entry (${code}): ${stderr.trim()}`));
        return;
      }
      resolve();
    });
    child.stdin.end(value, "utf8");
  });
}

async function linuxKeychainDelete(service: string, account: string): Promise<void> {
  try {
    await execFileAsync(
      "secret-tool",
      ["clear", "service", service, "username", account],
      { encoding: "utf8", timeout: 10_000 },
    );
  } catch (err) {
    const code = (err as { code?: number | string }).code;
    if (code === 1) return;
    throw new Error(`Failed to delete Secret Service entry: ${String(code ?? err)}`, { cause: err });
  }
}

export class SystemKeychainStore implements AgyLoginStore {
  private readonly service: string;
  private readonly account: string;
  private readonly fallbackFile: string;
  private readonly platform: NodeJS.Platform;

  constructor(options?: {
    service?: string;
    account?: string;
    fallbackFile?: string;
    platform?: NodeJS.Platform;
  }) {
    this.service = options?.service ?? KEYCHAIN_SERVICE;
    this.account = options?.account ?? KEYCHAIN_ACCOUNT;
    this.fallbackFile =
      options?.fallbackFile ?? join(homedir(), ".gemini", STANDALONE_TOKEN_FILENAME);
    this.platform = options?.platform ?? process.platform;
  }

  async read(): Promise<string | null> {
    if (this.platform === "darwin") {
      return macosKeychainRead(this.service, this.account);
    }
    if (this.platform === "linux") {
      return linuxKeychainRead(this.service, this.account);
    }
    throw new Error(
      `Direct OS keychain switching is not implemented for platform "${this.platform}". Use isolated file auth mode (default) or import credentials.`,
    );
  }

  async write(value: string): Promise<void> {
    if (this.platform === "darwin") {
      await macosKeychainWrite(this.service, this.account, value);
      return;
    }
    if (this.platform === "linux") {
      await linuxKeychainWrite(this.service, this.account, value);
      return;
    }
    throw new Error(
      `Direct OS keychain switching is not implemented for platform "${this.platform}".`,
    );
  }

  async delete(): Promise<void> {
    if (this.platform === "darwin") {
      await macosKeychainDelete(this.service, this.account);
      return;
    }
    if (this.platform === "linux") {
      await linuxKeychainDelete(this.service, this.account);
      return;
    }
    throw new Error(
      `Direct OS keychain switching is not implemented for platform "${this.platform}".`,
    );
  }

  async writeCredential(credential: Record<string, unknown>): Promise<void> {
    await this.write(encodeAgyCredential(credential, this.platform));
  }

  async syncFallback(credential: Record<string, unknown>): Promise<void> {
    await syncFallbackTokenFile(this.fallbackFile, credential);
  }
}
