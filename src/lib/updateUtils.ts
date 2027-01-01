import type { UpdateStatus } from "../components/UpdateModal";

export const UPDATE_REFRESH_BEFORE_INSTALL_MS = 30_000;
export const UPDATE_BACKGROUND_INTERVAL_MS = 15 * 60 * 1000;
export const UPDATE_FOCUS_THROTTLE_MS = 5 * 60 * 1000;

export const UPDATE_NO_CACHE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
};

export interface BackgroundUpdateCheckParams {
  status: UpdateStatus;
  isChecking: boolean;
  modalOpen: boolean;
  now: number;
  lastCheckAt: number;
  minIntervalMs: number;
}

/**
 * Background checks keep running even after an update has already been found,
 * so the cached target upgrades automatically from e.g. v0.1.29 -> v0.1.32
 * without requiring multi-hop updates.
 */
export function shouldRunBackgroundUpdateCheck(
  params: BackgroundUpdateCheckParams
): boolean {
  if (params.isChecking || params.modalOpen) return false;
  if (params.status === "downloading" || params.status === "installing") {
    return false;
  }
  if (
    params.minIntervalMs > 0 &&
    params.lastCheckAt > 0 &&
    params.now - params.lastCheckAt < params.minIntervalMs
  ) {
    return false;
  }
  return true;
}

/**
 * Returns true if the cached update metadata is old enough that we should
 * re-check latest.json right before starting downloadAndInstall().
 */
export function shouldRefreshBeforeInstall(
  now: number,
  lastCheckAt: number,
  maxAgeMs = UPDATE_REFRESH_BEFORE_INSTALL_MS
): boolean {
  if (lastCheckAt <= 0) return true;
  return now - lastCheckAt >= maxAgeMs;
}
