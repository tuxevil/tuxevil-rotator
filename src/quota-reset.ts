import type { ModelQuota, QuotaWindow } from "./types.js";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

function resolveReconciledTimerType(
  windowKey: string,
  durationMs: number | undefined,
  anyActive: boolean,
): ModelQuota["timerType"] {
  if (!anyActive) return "fresh";
  const lower = windowKey.trim().toLowerCase();
  if (lower === "5h") return "5h";
  if (lower === "weekly" || lower === "7d") return "7d";
  if (lower === "monthly") return "monthly";
  if (durationMs !== undefined && durationMs <= SIX_HOURS_MS) return "5h";
  return "7d";
}

function selectDominantWindow(windows: QuotaWindow[]): QuotaWindow {
  return windows.reduce((best, w) => {
    if (w.percentRemaining < best.percentRemaining) return w;
    if (w.percentRemaining > best.percentRemaining) return best;
    // Mirror the AGY quota parser: on percent ties, an active window wins
    // over a shorter inactive one so timerType reflects the live window.
    if (w.active !== best.active) return w.active ? w : best;
    return (w.durationMs ?? Infinity) < (best.durationMs ?? Infinity) ? w : best;
  }, windows[0]);
}

/**
 * Restores expired quota windows to 100% / Idle once their reset timestamp
 * has elapsed (`resetTime <= now`), and recomputes the parent pool summary.
 * Pure helper shared by backend runtime state and dashboard UI rendering.
 */
export function reconcileQuotaRowReset(
  quota: ModelQuota,
  now = Date.now(),
): { quota: ModelQuota; changed: boolean } {
  if (quota.windows && quota.windows.length > 0) {
    let anyWindowChanged = false;
    const nextWindows = quota.windows.map((win) => {
      if (!win.resetTime) return win;
      const resetAt = Date.parse(win.resetTime);
      if (Number.isFinite(resetAt) && resetAt <= now) {
        anyWindowChanged = true;
        return {
          ...win,
          percentRemaining: 100,
          resetTime: null,
          active: false,
        };
      }
      return win;
    });

    if (!anyWindowChanged) {
      return { quota, changed: false };
    }

    const dominant = selectDominantWindow(nextWindows);
    const earliestReset =
      nextWindows
        .filter((w) => w.active && Boolean(w.resetTime))
        .map((w) => w.resetTime as string)
        .filter((r) => {
          const ms = Date.parse(r);
          return Number.isFinite(ms) && ms > now;
        })
        .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;

    const anyActive = nextWindows.some((w) => w.active);
    const timerType = resolveReconciledTimerType(
      dominant.window,
      dominant.durationMs,
      anyActive,
    );

    return {
      quota: {
        ...quota,
        windows: nextWindows,
        percentRemaining: dominant.percentRemaining,
        resetTime: earliestReset,
        timerType,
      },
      changed: true,
    };
  }

  if (quota.resetTime) {
    const resetAt = Date.parse(quota.resetTime);
    if (Number.isFinite(resetAt) && resetAt <= now) {
      return {
        quota: {
          ...quota,
          percentRemaining: 100,
          resetTime: null,
          timerType: "fresh",
        },
        changed: true,
      };
    }
  }

  return { quota, changed: false };
}
