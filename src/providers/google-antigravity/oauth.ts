import { createHash, randomBytes } from "node:crypto";
import {
	ANTIGRAVITY_CLIENT_METADATA,
	CLIENT_ID,
	CLIENT_SECRET,
	GOOGLE_USERINFO_ENDPOINTS,
	OAUTH_TOKEN_USER_AGENT,
	REQUEST_USER_AGENT,
	TOKEN_URL,
} from "../../types.js";
import { fetchWithRetry } from "../../fetch-with-retry.js";

export const DEFAULT_REDIRECT_URI = "http://localhost:51121/oauth-callback";
export const SCOPES = [
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
	"https://www.googleapis.com/auth/aicode",
];
export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

export interface OAuthClientConfig {
	clientId: string;
	clientSecret: string;
	redirectUri: string;
}

export interface TokenExchangeResult {
	accessToken: string;
	refreshToken: string;
	expiresIn: number;
}

export function getOAuthClientConfig(
	env: NodeJS.ProcessEnv = process.env,
): OAuthClientConfig {
	const clientId = env.ANTIGRAVITY_CLIENT_ID?.trim() || CLIENT_ID;
	const clientSecret = env.ANTIGRAVITY_CLIENT_SECRET?.trim() || CLIENT_SECRET;
	const redirectUri = env.ANTIGRAVITY_REDIRECT_URI?.trim() || DEFAULT_REDIRECT_URI;
	try {
		const redirectUrl = new URL(redirectUri);
		if (redirectUrl.protocol !== "http:" && redirectUrl.protocol !== "https:") {
			throw new Error("unsupported protocol");
		}
	} catch {
		throw new Error("Invalid OAuth redirect URI: use an absolute http:// or https:// URL.");
	}

	return {
		clientId,
		clientSecret,
		redirectUri,
	};
}

let warnedAboutFallback = false;

/**
 * Check whether the rotator is using the legacy compatibility OAuth client.
 * Operator-provided credentials always take precedence. The fallback remains
 * available so existing installations do not break during upgrades.
 *
 * The warning is printed at most once per process to avoid log spam.
 */
export function warnIfUsingFallbackOAuthCreds(env: NodeJS.ProcessEnv = process.env): boolean {
	const usingFallbackId = !env.ANTIGRAVITY_CLIENT_ID?.trim();
	const usingFallbackSecret = !env.ANTIGRAVITY_CLIENT_SECRET?.trim();
	if (!usingFallbackId && !usingFallbackSecret) return false;
	if (warnedAboutFallback) return true;
	warnedAboutFallback = true;
	const missing: string[] = [];
	if (usingFallbackId) missing.push("ANTIGRAVITY_CLIENT_ID");
	if (usingFallbackSecret) missing.push("ANTIGRAVITY_CLIENT_SECRET");
	console.warn(
		"Using the bundled legacy OAuth client credentials " +
		`(missing env: ${missing.join(" and ")}). Set ${missing.join(" and ")} to your own registered OAuth client when convenient.`,
	);
	return true;
}

export function isHostedOAuthConfigured(): boolean {
	try {
		const { redirectUri } = getOAuthClientConfig();
		const url = new URL(redirectUri);
		return url.hostname !== "localhost" && url.hostname !== "127.0.0.1";
	} catch {
		return false;
	}
}

export function generatePkce(): { verifier: string; challenge: string } {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	return { verifier, challenge };
}

export function generateState(): string {
	return randomBytes(24).toString("base64url");
}

export function buildAuthUrl(state: string, challenge: string): string {
	const oauth = getOAuthClientConfig();
	const authParams = new URLSearchParams({
		client_id: oauth.clientId,
		response_type: "code",
		redirect_uri: oauth.redirectUri,
		scope: SCOPES.join(" "),
		code_challenge: challenge,
		code_challenge_method: "S256",
		state,
		access_type: "offline",
		prompt: "consent",
	});

	return `${AUTH_URL}?${authParams.toString()}`;
}

export async function exchangeAuthorizationCode(code: string, verifier: string): Promise<TokenExchangeResult> {
	const oauth = getOAuthClientConfig();
	const tokenResponse = await fetchWithRetry(TOKEN_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			"User-Agent": OAUTH_TOKEN_USER_AGENT,
		},
		body: new URLSearchParams({
			client_id: oauth.clientId,
			client_secret: oauth.clientSecret,
			code,
			grant_type: "authorization_code",
			redirect_uri: oauth.redirectUri,
			code_verifier: verifier,
		}),
	});

	if (!tokenResponse.ok) {
		const error = await tokenResponse.text();
		throw new Error(`Token exchange failed: ${error}`);
	}

	const tokenData = (await tokenResponse.json()) as {
		access_token: string;
		refresh_token?: string;
		expires_in: number;
	};

	if (!tokenData.refresh_token) {
		throw new Error("No refresh token received. Try again.");
	}

	return {
		accessToken: tokenData.access_token,
		refreshToken: tokenData.refresh_token,
		expiresIn: tokenData.expires_in,
	};
}

export interface ProjectDiscoveryResult {
	projectId: string;
	source: "google";
	endpoint: string;
}

// Antigravity.app's hub launches language_server with
// --cloud_code_endpoint https://daily-cloudcode-pa.googleapis.com, so
// loadCodeAssist only goes there; cloudcode-pa is the GCP-ToS host.
const LOAD_CODE_ASSIST_ENDPOINTS = [
	"https://daily-cloudcode-pa.googleapis.com",
	"https://cloudcode-pa.googleapis.com",
] as const;

const ONBOARD_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const ONBOARD_USER_ENDPOINT = `${ONBOARD_ENDPOINT}/v1internal:onboardUser`;
// Antigravity's language_server onboards with this literal tier and polls the
// returned operation with GET {endpoint}/v1internal/{name} about once a second.
const ONBOARD_TIER_ID = "free-tier";
const ONBOARD_MAX_POLLS = 30;
let onboardPollIntervalMs = 1_000;

/** Test hook: shortens the operation poll interval. */
export function setOnboardPollIntervalForTests(ms: number): void {
	onboardPollIntervalMs = ms;
}

/** Login failure with a message that is safe to show on the login page. */
export class ProjectProvisioningError extends Error {
	constructor(message: string, readonly userMessage: string) {
		super(message);
		this.name = "ProjectProvisioningError";
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractProjectId(data: Record<string, unknown> | null): string | null {
	if (!data || typeof data !== "object") return null;
	for (const key of ["cloudaicompanionProject", "projectId", "project"]) {
		const value = data[key];
		if (typeof value === "string" && value.trim()) return value.trim();
		if (
			value &&
			typeof value === "object" &&
			typeof (value as { id?: unknown }).id === "string" &&
			((value as { id: string }).id as string).trim()
		) {
			return ((value as { id: string }).id as string).trim();
		}
	}
	return null;
}

/** Google error status/reason only; never echoes credentials. */
async function briefError(response: Response): Promise<string> {
	const text = await response.text().catch(() => "");
	try {
		const error = (JSON.parse(text) as { error?: Record<string, unknown> }).error ?? {};
		const details = Array.isArray(error.details) ? error.details : [];
		const reasons = details
			.map((d) => (d && typeof d === "object" ? (d as { reason?: unknown }).reason : undefined))
			.filter((r): r is string => typeof r === "string");
		return [error.status, ...reasons, typeof error.message === "string" ? error.message.slice(0, 160) : ""]
			.filter(Boolean).join(" ");
	} catch {
		return text.replace(/\s+/g, " ").slice(0, 160);
	}
}

function describeTiers(data: Record<string, unknown> | null): string {
	const tiers = Array.isArray(data?.allowedTiers) ? data.allowedTiers : [];
	const ids = tiers.map((t) => (t && typeof t === "object" ? String((t as { id?: unknown }).id) : "?"));
	const current = data?.currentTier && typeof data.currentTier === "object" ? String((data.currentTier as { id?: unknown }).id) : "none";
	const ineligible = Array.isArray(data?.ineligibleTiers)
		? data.ineligibleTiers.map((t) => (t && typeof t === "object" ? String((t as { reasonCode?: unknown }).reasonCode) : "?"))
		: [];
	return `current=${current} allowed=${ids.join(",") || "none"} ineligible=${ineligible.join(",") || "none"}`;
}

function findIneligibleFreeTier(data: Record<string, unknown> | null): Record<string, unknown> | null {
	const tiers = Array.isArray(data?.ineligibleTiers) ? data.ineligibleTiers : [];
	for (const tier of tiers) {
		if (tier && typeof tier === "object" && (tier as { tierId?: unknown }).tierId === ONBOARD_TIER_ID) {
			return tier as Record<string, unknown>;
		}
	}
	return null;
}

function operationProject(data: Record<string, unknown>): string | null {
	const inner = data.response && typeof data.response === "object"
		? (data.response as Record<string, unknown>)
		: data;
	return extractProjectId(inner);
}

async function onboardUser(accessToken: string): Promise<string> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${accessToken}`,
		"Content-Type": "application/json",
		"User-Agent": REQUEST_USER_AGENT,
	};
	const failed = (detail: string) => {
		console.warn(`[cli-login] onboardUser ${detail}`);
		return new ProjectProvisioningError(
			`Cloud Code project provisioning failed: ${detail}`,
			"Google could not create the Cloud Code project for this account. Open Antigravity once with this account, send one message, then retry.",
		);
	};

	let response = await fetchWithRetry(ONBOARD_USER_ENDPOINT, {
		method: "POST",
		headers,
		body: JSON.stringify({ tierId: ONBOARD_TIER_ID, metadata: ANTIGRAVITY_CLIENT_METADATA }),
		retryPolicy: "antigravity",
	});
	for (let poll = 0; ; poll++) {
		if (!response.ok) throw failed(`HTTP ${response.status}: ${await briefError(response)}`);
		const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
		if (!data) throw failed("returned an unreadable response");
		if (data.error && typeof data.error === "object") {
			const message = (data.error as { message?: unknown }).message;
			throw failed(`operation failed: ${typeof message === "string" ? message.slice(0, 160) : "unknown error"}`);
		}
		if (data.done === true) {
			const projectId = operationProject(data);
			if (!projectId) throw failed("finished without a project");
			return projectId;
		}
		const name = typeof data.name === "string" ? data.name : "";
		if (!name) throw failed("returned an unfinished operation without a name");
		if (poll >= ONBOARD_MAX_POLLS) throw failed(`operation ${name} still running after ${ONBOARD_MAX_POLLS} polls`);
		await sleep(onboardPollIntervalMs);
		response = await fetchWithRetry(`${ONBOARD_ENDPOINT}/v1internal/${name}`, {
			method: "GET",
			headers,
			retryPolicy: "antigravity",
		});
	}
}

export async function discoverProject(accessToken: string): Promise<ProjectDiscoveryResult> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${accessToken}`,
		"Content-Type": "application/json",
		"User-Agent": REQUEST_USER_AGENT,
	};

	let lastLoadData: Record<string, unknown> | null = null;

	for (const endpoint of LOAD_CODE_ASSIST_ENDPOINTS) {
		try {
			const response = await fetchWithRetry(`${endpoint}/v1internal:loadCodeAssist`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					metadata: { ideType: "ANTIGRAVITY" },
				}),
				retryPolicy: "antigravity",
			});

			if (response.ok) {
				const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
				lastLoadData = data;
				const projectId = extractProjectId(data);
				if (projectId) {
					return { projectId, source: "google", endpoint };
				}
				console.warn(`[cli-login] loadCodeAssist ${endpoint}: no project (tiers: ${describeTiers(data)})`);
			} else {
				console.warn(`[cli-login] loadCodeAssist ${endpoint} HTTP ${response.status}: ${await briefError(response)}`);
			}
		} catch (err) {
			console.warn(`[cli-login] loadCodeAssist ${endpoint} failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	if (!lastLoadData) {
		throw new ProjectProvisioningError(
			"Could not discover Cloud Code companion project ID from Google: loadCodeAssist failed on every endpoint.",
			"Google did not answer the Cloud Code account check. Wait a minute and retry.",
		);
	}

	// Same gate as Antigravity: an ineligible free tier stops onboarding.
	const ineligible = findIneligibleFreeTier(lastLoadData);
	if (ineligible) {
		const reason = typeof ineligible.reasonMessage === "string" ? ineligible.reasonMessage : "";
		const code = typeof ineligible.reasonCode === "string" ? ineligible.reasonCode : "UNKNOWN";
		const url = typeof ineligible.validationUrl === "string" ? ineligible.validationUrl : "";
		throw new ProjectProvisioningError(
			`Account is not eligible for the Antigravity free tier (${code})`,
			`Google says this account cannot use Antigravity (${code})${reason ? `: ${reason}` : "."}${url ? ` Verify the account at ${url} and retry.` : ""}`,
		);
	}

	const projectId = await onboardUser(accessToken);
	return { projectId, source: "google", endpoint: ONBOARD_USER_ENDPOINT };
}

export async function getUserEmail(accessToken: string): Promise<string | undefined> {
	try {
		const response = await fetchWithRetry(GOOGLE_USERINFO_ENDPOINTS[0], {
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"User-Agent": OAUTH_TOKEN_USER_AGENT,
				"Accept-Encoding": "gzip",
			},
		});
		if (response.ok) {
			const data = (await response.json()) as { email?: string };
			return data.email;
		}
	} catch {
		// Ignore
	}
	return undefined;
}
