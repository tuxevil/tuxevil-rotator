import { rotatorEnv } from "../../env.js";

/** Env var (TUXEVIL_ROTATOR_ prefix) that opts in to Google kickstarts. */
export const GOOGLE_KICKSTART_ENV = "TUXEVIL_ROTATOR_GOOGLE_KICKSTART";

/**
 * Antigravity.app never sends warm-up requests, so Google kickstarts (manual
 * and auto-warmup) stay off unless the operator sets
 * TUXEVIL_ROTATOR_GOOGLE_KICKSTART=true. Other providers are unaffected.
 */
export function isGoogleKickstartEnabled(): boolean {
  return rotatorEnv("GOOGLE_KICKSTART")?.trim().toLowerCase() === "true";
}
