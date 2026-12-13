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
    // When multiple windows are simultaneously exhausted (0%), the longer
    // blocking window (e.g. weekly over 5h) governs when the pool recovers.
    if (w.percentRemaining === 0 && best.percentRemaining === 0) {
      const wReset = w.resetTime ? Date.parse(w.resetTime) : -Infinity;
      const bestReset = best.resetTime ? Date.parse(best.resetTime) : -Infinity;
      if (Number.isFinite(wReset) && Number.isFinite(bestReset) && wReset !== bestReset) {
        return wReset > bestReset ? w : best;
      }
      return (w.durationMs ?? -Infinity) > (best.durationMs ?? -Infinity) ? w : best;
    }
    // Mirror the AGY quota parser: on percent ties, an active window wins
    // over a shorter inactive one so timerType reflects the live window.
    if (w.active !== best.active) return w.active ? w : best;
    return (w.durationMs ?? Infinity) < (best.durationMs ?? Infinity) ? w : best;
  }, windows[0]);
}

/**
 * Resolves the parent pool's summary `resetTime` from its sub-windows.
 * When any window is exhausted (`0%`), returns the LATEST reset among exhausted
 * windows so a shorter non-exhausted window (e.g. 5h at 95%) never masks a
 * blocking weekly exhaustion (0% in 34h). Otherwise returns the earliest active reset.
 */
export function resolveQuotaSummaryResetTime(
  windows: readonly QuotaWindow[],
  now?: number,
): string | null {
  if (windows.length === 0) return null;
  const usable = windows.filter((w) => !w.disabled);
  const poolWindows = usable.length > 0 ? usable : windows;
  const isValidReset = (resetTime: string | null | undefined): resetTime is string => {
    if (!resetTime) return false;
    const ms = Date.parse(resetTime);
    if (!Number.isFinite(ms)) return false;
    return now === undefined ? true : ms > now;
  };

  const exhaustedResets = poolWindows
    .filter((w) => w.percentRemaining === 0 && isValidReset(w.resetTime))
    .map((w) => w.resetTime as string)
    .sort((a, b) => Date.parse(b) - Date.parse(a));
  if (exhaustedResets.length > 0) {
    return exhaustedResets[0];
  }

  const activeResets = poolWindows
    .filter((w) => w.active && isValidReset(w.resetTime))
    .map((w) => w.resetTime as string)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  if (activeResets.length > 0) {
    return activeResets[0];
  }

  const anyResets = poolWindows
    .filter((w) => isValidReset(w.resetTime))
    .map((w) => w.resetTime as string)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return anyResets[0] ?? null;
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

    const dominant = selectDominantWindow(nextWindows);
    const summaryReset = resolveQuotaSummaryResetTime(nextWindows, now);
    const anyActive = nextWindows.some((w) => w.active);
    const timerType = resolveReconciledTimerType(
      dominant.window,
      dominant.durationMs,
      anyActive,
    );

    const exhaustedResetDrifted =
      dominant.percentRemaining === 0 &&
      summaryReset !== null &&
      quota.resetTime !== summaryReset;

    if (!anyWindowChanged && !exhaustedResetDrifted) {
      return { quota, changed: false };
    }

    return {
      quota: {
        ...quota,
        windows: nextWindows,
        percentRemaining: dominant.percentRemaining,
        resetTime: summaryReset,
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
