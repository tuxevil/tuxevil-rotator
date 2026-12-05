/**
 * Retired Antigravity model ids that can remain in persisted per-model
 * assignments after Google removes them from every account's catalog.
 * Keep requests unroutable; suppress their stale dashboard diagnostics.
 */
export const DEPRECATED_ANTIGRAVITY_MODEL_IDS: ReadonlySet<string> = new Set([
  "claude-opus-4-6-thinking",
  "gemini-2.5-pro",
  "gemini-pro-agent",
  "gemini-4-argon-medium",
  "gemini-3.8-flash-high",
  "gemini-4-argon-high",
  "gemini-4-argon-low",
]);

export function isDeprecatedAntigravityModel(modelId: string): boolean {
  return DEPRECATED_ANTIGRAVITY_MODEL_IDS.has(modelId.trim().toLowerCase());
}
