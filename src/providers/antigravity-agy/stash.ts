// Login stash (agy-login-stash.json): preserves uncollected or unrecognized
// keychain sign-ins before overwriting the OS keychain, matching cc-switch's
// `agy_account/stash.rs` fail-closed semantics.

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { atomicWritePrivate } from "./keychain.js";

export const UNRECOGNIZED_KEY = "unrecognized";
const STASH_VERSION = 1;

interface StashedLogin {
  raw: string;
  saved_at: number;
}

interface LoginStash {
  version: number;
  logins: Record<string, StashedLogin>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unreadableError(stashPath: string, reason: string): Error {
  return new Error(
    `Antigravity login stash ${stashPath} cannot be parsed (${reason}). Refusing to overwrite existing stashed sign-ins.`,
  );
}

async function loadStash(stashPath: string): Promise<LoginStash> {
  let rawBytes: string;
  try {
    rawBytes = await readFile(stashPath, "utf8");
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: STASH_VERSION, logins: {} };
    }
    throw unreadableError(
      stashPath,
      err instanceof Error ? err.message : String(err),
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes);
  } catch (err) {
    throw unreadableError(
      stashPath,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!isRecord(parsed)) {
    throw unreadableError(stashPath, "expected JSON object");
  }

  if ("logins" in parsed) {
    if (!isRecord(parsed.logins)) {
      throw unreadableError(stashPath, "invalid `logins` map");
    }
    const logins: Record<string, StashedLogin> = {};
    for (const [key, entry] of Object.entries(parsed.logins)) {
      if (!isRecord(entry) || typeof entry.raw !== "string") {
        throw unreadableError(stashPath, `invalid stashed entry for "${key}"`);
      }
      logins[key] = {
        raw: entry.raw,
        saved_at: typeof entry.saved_at === "number" ? entry.saved_at : 0,
      };
    }
    return {
      version: typeof parsed.version === "number" ? parsed.version : STASH_VERSION,
      logins,
    };
  }

  // Legacy single-entry format: { raw, saved_at }
  if (typeof parsed.raw !== "string") {
    throw unreadableError(stashPath, "missing `logins`");
  }
  return {
    version: STASH_VERSION,
    logins: {
      [UNRECOGNIZED_KEY]: {
        raw: parsed.raw,
        saved_at: typeof parsed.saved_at === "number" ? parsed.saved_at : 0,
      },
    },
  };
}

async function saveStash(stashPath: string, stash: LoginStash): Promise<void> {
  const payload = JSON.stringify(
    {
      version: STASH_VERSION,
      logins: stash.logins,
    },
    null,
    2,
  );
  await atomicWritePrivate(stashPath, `${payload}\n`);
}

export async function putStashedLogin(
  stashPath: string,
  key: string,
  raw: string,
): Promise<void> {
  const stash = await loadStash(stashPath);
  stash.logins[key] = {
    raw,
    saved_at: Date.now(),
  };
  await saveStash(stashPath, stash);
}

export async function forgetStashedLogin(stashPath: string, key: string): Promise<void> {
  if (!existsSync(stashPath)) return;
  const stash = await loadStash(stashPath);
  if (!(key in stash.logins)) return;
  delete stash.logins[key];
  await saveStash(stashPath, stash);
}

export async function getStashedRaw(stashPath: string, key: string): Promise<string | null> {
  if (!existsSync(stashPath)) return null;
  const stash = await loadStash(stashPath);
  return stash.logins[key]?.raw ?? null;
}
