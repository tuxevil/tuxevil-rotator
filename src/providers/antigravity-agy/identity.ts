// Local identity parsing and matching for Antigravity CLI/Desktop credentials.
// Mirrors cc-switch's agy_account/identity.rs + mod.rs rules without ever
// sending OAuth client secrets or token-info requests directly to Google.

export const ANTIGRAVITY_AGY_PROVIDER_ID = "antigravity-agy";

export interface AgyIdentityClaims {
  sub?: string;
  email?: string;
  name?: string;
}

export interface AgyStoredAccountLookup {
  sub: string;
  email?: string;
  credential: Record<string, unknown>;
}

export interface AgyIdentityStoreView {
  accounts: Record<string, AgyStoredAccountLookup>;
  dismissed: string[];
  dismissed_emails: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decode an id_token JWT payload locally without verifying the signature.
 * Mirrors cc-switch `identity::identity(id_token)`. Requires a non-empty `sub`.
 */
export function parseIdTokenClaims(idToken: string): AgyIdentityClaims | null {
  if (typeof idToken !== "string" || !idToken) return null;
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  const payloadB64 = parts[1].replace(/=+$/, "");
  try {
    const padded = payloadB64
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(payloadB64.length / 4) * 4, "=");
    const rawJson = Buffer.from(padded, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed)) return null;
    const sub = typeof parsed.sub === "string" ? parsed.sub : undefined;
    if (!sub) return null;
    const email = typeof parsed.email === "string" ? parsed.email : undefined;
    const name = typeof parsed.name === "string" ? parsed.name : undefined;
    return {
      sub,
      ...(email ? { email } : {}),
      ...(name ? { name } : {}),
    };
  } catch {
    return null;
  }
}

export function emailAccountId(email: string): string {
  return `email:${email.trim().toLowerCase()}`;
}

export function refreshTokenOf(credential: unknown): string | undefined {
  if (!isRecord(credential)) return undefined;
  const token = credential.token;
  if (!isRecord(token)) return undefined;
  const rt = token.refresh_token;
  return typeof rt === "string" && rt.length > 0 ? rt : undefined;
}

export function accessTokenOf(credential: unknown): string | undefined {
  if (!isRecord(credential)) return undefined;
  const token = credential.token;
  if (!isRecord(token)) return undefined;
  const at = token.access_token;
  return typeof at === "string" && at.length > 0 ? at : undefined;
}

export function tokenExpiryOf(credential: unknown): string | undefined {
  if (!isRecord(credential)) return undefined;
  const token = credential.token;
  if (!isRecord(token)) return undefined;
  const expiry = token.expiry;
  return typeof expiry === "string" && expiry.trim().length > 0 ? expiry.trim() : undefined;
}

/**
 * agy 1.5 `/logout` leaves metadata-only JSON (writer_id, auth_method) in the
 * keychain without tokens. Treat that as logged-out rather than unrecognized.
 */
export function isLoggedOutMetadata(credential: unknown): boolean {
  if (!isRecord(credential)) return false;
  if (refreshTokenOf(credential) || accessTokenOf(credential)) return false;
  const token = credential.token;
  if (token === undefined || token === null) return true;
  return isRecord(token) && Object.keys(token).length === 0;
}

/**
 * agy 1.5+ writes `id_token_email` instead of `id_token`.
 */
export function liveEmailOf(credential: unknown): string | undefined {
  if (!isRecord(credential)) return undefined;
  if (typeof credential.id_token_email === "string") {
    const trimmed = credential.id_token_email.trim();
    if (trimmed) return trimmed;
  }
  if (typeof credential.id_token === "string") {
    const claims = parseIdTokenClaims(credential.id_token);
    const trimmed = claims?.email?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function matchStored(
  store: AgyIdentityStoreView,
  credential: Record<string, unknown>,
): AgyIdentityClaims | null {
  const refreshToken = refreshTokenOf(credential);
  if (!refreshToken) return null;
  const email = liveEmailOf(credential);
  const emailLower = email?.toLowerCase();

  const accounts = Object.values(store.accounts);
  const byToken = accounts.find(
    (account) => refreshTokenOf(account.credential) === refreshToken,
  );
  const matched =
    byToken ??
    (emailLower
      ? accounts.find(
          (account) => account.email?.trim().toLowerCase() === emailLower,
        )
      : undefined);

  if (matched) {
    return {
      sub: matched.sub,
      ...(email ?? matched.email ? { email: email ?? matched.email } : {}),
    };
  }

  if (emailLower) {
    for (const [sub, storedEmail] of Object.entries(store.dismissed_emails)) {
      if (storedEmail.trim().toLowerCase() === emailLower) {
        return { sub, email: storedEmail };
      }
    }
  }
  return null;
}

/**
 * Identify who owns a decoded keychain credential using cc-switch precedence:
 * 1. `id_token.sub` already present in stored accounts or `dismissed`
 * 2. Stored/dismissed match by `refresh_token`, then case-insensitive `email`
 * 3. `id_token` claims
 * 4. `id_token_email` -> `email:<lowercase>`
 */
export function identifyAgyCredential(
  store: AgyIdentityStoreView,
  credential: Record<string, unknown>,
): AgyIdentityClaims | null {
  const tokenClaims =
    typeof credential.id_token === "string"
      ? parseIdTokenClaims(credential.id_token)
      : null;

  if (tokenClaims?.sub) {
    if (
      Object.prototype.hasOwnProperty.call(store.accounts, tokenClaims.sub) ||
      store.dismissed.includes(tokenClaims.sub)
    ) {
      return { ...tokenClaims };
    }
  }

  const stored = matchStored(store, credential);
  if (stored && tokenClaims) {
    return {
      ...tokenClaims,
      sub: stored.sub,
      email: tokenClaims.email ?? stored.email,
    };
  }
  if (stored) return stored;
  if (tokenClaims) return tokenClaims;

  const email = liveEmailOf(credential);
  if (!email) return null;
  return {
    sub: emailAccountId(email),
    email,
  };
}
