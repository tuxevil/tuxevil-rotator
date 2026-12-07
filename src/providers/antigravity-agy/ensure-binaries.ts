// On-demand verification and installation of Antigravity `language_server` and
// `agy` CLI binaries when associating Antigravity AGY accounts.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rotatorEnv } from "../../env.js";
import { logger } from "../../logger.js";
import { findAgyBinary } from "./acp-login.js";
import { resolveLanguageServerBinary } from "./ls-manager.js";

const installLogger = logger.child("provider/antigravity-agy/install");
const INSTALL_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_AGY_AUTO_INSTALL = true;

export interface EnsureAgyBinariesResult {
  installed: boolean;
  languageServerPath: string | null;
  agyPath: string | null;
}

export interface EnsureAgyBinariesOptions {
  requireLanguageServer?: boolean;
  requireAgy?: boolean;
  platform?: NodeJS.Platform;
  checkLs?: () => string | null;
  checkAgy?: () => string | null;
  runScript?: (
    scriptPath: string,
    args: string[],
    platform: NodeJS.Platform,
  ) => Promise<void>;
  autoInstall?: boolean;
}

export function getPackageRootDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "..");
}

export function getAgyInstallScriptPath(
  platform: NodeJS.Platform = process.platform,
): string {
  const filename =
    platform === "win32" ? "install-agy-binaries.ps1" : "install-agy-binaries.sh";
  return join(getPackageRootDir(), "scripts", filename);
}

function rawAgyAutoInstallSetting(): string {
  return (
    rotatorEnv("AGY_AUTO_INSTALL") ||
    process.env.ANTIGRAVITY_AGY_AUTO_INSTALL ||
    process.env.AGY_AUTO_INSTALL ||
    ""
  )
    .trim()
    .toLowerCase();
}

export function isAgyAutoInstallDisabled(): boolean {
  const raw = rawAgyAutoInstallSetting();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

export function isAgyAutoInstallEnabled(): boolean {
  const raw = rawAgyAutoInstallSetting();
  if (!raw) return DEFAULT_AGY_AUTO_INSTALL;
  return !isAgyAutoInstallDisabled();
}

function defaultRunInstallScript(
  scriptPath: string,
  args: string[],
  platform: NodeJS.Platform,
): Promise<void> {
  if (!existsSync(scriptPath)) {
    throw new Error(`Antigravity AGY installer script not found: ${scriptPath}`);
  }
  const cmd = platform === "win32" ? "powershell.exe" : "bash";
  const fullArgs =
    platform === "win32"
      ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...args]
      : [scriptPath, ...args];

  return new Promise<void>((resolvePromise, reject) => {
    const child = spawn(cmd, fullArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    const outputTail: string[] = [];
    const onChunk = (level: "info" | "warn", chunk: Buffer | string) => {
      const text = chunk.toString();
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        outputTail.push(trimmed);
        if (outputTail.length > 25) outputTail.shift();
        installLogger.log(level, trimmed);
      }
    };
    child.stdout?.on("data", (d) => onChunk("info", d));
    child.stderr?.on("data", (d) => onChunk("warn", d));

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      reject(
        new Error(
          `Timed out installing Antigravity AGY binaries after ${INSTALL_TIMEOUT_MS / 1000}s`,
        ),
      );
    }, INSTALL_TIMEOUT_MS);
    timer.unref?.();

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise();
        return;
      }
      const tail = outputTail.slice(-5).join(" | ");
      reject(
        new Error(
          `Antigravity AGY installer failed (exit=${String(code)})${tail ? `: ${tail}` : ""}`,
        ),
      );
    });
  });
}

let inflightDefaultEnsure: Promise<EnsureAgyBinariesResult> | null = null;

async function runEnsureAgyBinariesOnce(
  options?: EnsureAgyBinariesOptions,
): Promise<EnsureAgyBinariesResult> {
  const requireLs = options?.requireLanguageServer ?? true;
  const requireAgy = options?.requireAgy ?? true;
  const platform = options?.platform ?? process.platform;
  const checkLs = options?.checkLs ?? resolveLanguageServerBinary;
  const checkAgy = options?.checkAgy ?? findAgyBinary;

  let languageServerPath = checkLs();
  let agyPath = checkAgy();

  const missingLs = requireLs && !languageServerPath;
  const missingAgy = requireAgy && !agyPath;

  if (!missingLs && !missingAgy) {
    return { installed: false, languageServerPath, agyPath };
  }

  const autoInstallEnabled =
    options?.autoInstall !== undefined
      ? options.autoInstall
      : isAgyAutoInstallEnabled();
  if (!autoInstallEnabled) {
    const missing = [
      ...(missingLs ? ["language_server"] : []),
      ...(missingAgy ? ["agy"] : []),
    ].join(", ");
    throw new Error(
      `Missing Antigravity AGY binaries (${missing}) and auto-install is disabled (AGY_AUTO_INSTALL=false).`,
    );
  }

  const scriptPath = getAgyInstallScriptPath(platform);
  const args: string[] = [];
  if (missingLs && !missingAgy) {
    args.push(platform === "win32" ? "-LsOnly" : "--ls-only");
  } else if (!missingLs && missingAgy) {
    args.push(platform === "win32" ? "-AgyOnly" : "--agy-only");
  }

  installLogger.log(
    "info",
    `Installing missing Antigravity AGY binaries (${[
      ...(missingLs ? ["language_server"] : []),
      ...(missingAgy ? ["agy"] : []),
    ].join(", ")}) via ${scriptPath}`,
  );

  const runner = options?.runScript ?? defaultRunInstallScript;
  await runner(scriptPath, args, platform);

  languageServerPath = checkLs();
  agyPath = checkAgy();

  const stillMissing: string[] = [];
  if (requireLs && !languageServerPath) stillMissing.push("language_server");
  if (requireAgy && !agyPath) stillMissing.push("agy");
  if (stillMissing.length > 0) {
    throw new Error(
      `Antigravity AGY installer finished, but ${stillMissing.join(" and ")} could not be found.`,
    );
  }

  return { installed: true, languageServerPath, agyPath };
}

/**
 * Verify that `language_server` and `agy` exist locally; if either is missing,
 * run the OS-appropriate installer script once (single-flight) on demand.
 */
export async function ensureAgyBinaries(
  options?: EnsureAgyBinariesOptions,
): Promise<EnsureAgyBinariesResult> {
  if (options) {
    return runEnsureAgyBinariesOnce(options);
  }
  if (!inflightDefaultEnsure) {
    inflightDefaultEnsure = runEnsureAgyBinariesOnce().finally(() => {
      inflightDefaultEnsure = null;
    });
  }
  return inflightDefaultEnsure;
}
