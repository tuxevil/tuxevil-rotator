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

export interface StashStorage {
  label: string;
  exists(): boolean;
  read(): Promise<string | null>;
  write(payload: string): Promise<void>;
}

function fileStashStorage(stashPath: string): StashStorage {
  return {
    label: stashPath,
    exists: () => existsSync(stashPath),
    async read(): Promise<string | null> {
      try {
        return await readFile(stashPath, "utf8");
      } catch (err) {
        if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw err;
      }
    },
    write: (payload: string) => atomicWritePrivate(stashPath, payload),
  };
}

function resolveStashStorage(target: string | StashStorage): StashStorage {
  return typeof target === "string" ? fileStashStorage(target) : target;
}

function unreadableError(stashLabel: string, reason: string): Error {
  return new Error(
    `Antigravity login stash ${stashLabel} cannot be parsed (${reason}). Refusing to overwrite existing stashed sign-ins.`,
  );
}

async function loadStash(storage: StashStorage): Promise<LoginStash> {
  let rawBytes: string | null;
  try {
    rawBytes = await storage.read();
  } catch (err) {
    throw unreadableError(
      storage.label,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (rawBytes === null) {
    return { version: STASH_VERSION, logins: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes);
  } catch (err) {
    throw unreadableError(
      storage.label,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!isRecord(parsed)) {
    throw unreadableError(storage.label, "expected JSON object");
  }

  if ("logins" in parsed) {
    if (!isRecord(parsed.logins)) {
      throw unreadableError(storage.label, "invalid `logins` map");
    }
    const logins: Record<string, StashedLogin> = {};
    for (const [key, entry] of Object.entries(parsed.logins)) {
      if (!isRecord(entry) || typeof entry.raw !== "string") {
        throw unreadableError(storage.label, `invalid stashed entry for "${key}"`);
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
    throw unreadableError(storage.label, "missing `logins`");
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

async function saveStash(storage: StashStorage, stash: LoginStash): Promise<void> {
  const payload = JSON.stringify(
    {
      version: STASH_VERSION,
      logins: stash.logins,
    },
    null,
    2,
  );
  await storage.write(`${payload}\n`);
}

export async function putStashedLogin(
  stashTarget: string | StashStorage,
  key: string,
  raw: string,
): Promise<void> {
  const storage = resolveStashStorage(stashTarget);
  const stash = await loadStash(storage);
  stash.logins[key] = {
    raw,
    saved_at: Date.now(),
  };
  await saveStash(storage, stash);
}

export async function forgetStashedLogin(
  stashTarget: string | StashStorage,
  key: string,
): Promise<void> {
  const storage = resolveStashStorage(stashTarget);
  if (!storage.exists()) return;
  const stash = await loadStash(storage);
  if (!(key in stash.logins)) return;
  delete stash.logins[key];
  await saveStash(storage, stash);
}

export async function getStashedRaw(
  stashTarget: string | StashStorage,
  key: string,
): Promise<string | null> {
  const storage = resolveStashStorage(stashTarget);
  if (!storage.exists()) return null;
  const stash = await loadStash(storage);
  return stash.logins[key]?.raw ?? null;
}
