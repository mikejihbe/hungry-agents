import type { WindowSpec } from "../types.js";

const HOUR_MS = 3600 * 1000;

export interface ComputedTiming {
  windowStartMs: number;
  resetsAtMs: number;
  remainingHours: number;
  elapsedFraction: number;
  rolledOverSinceProbe: boolean;
}

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function computeWindowTiming(
  spec: WindowSpec,
  nowMs: number,
  probedAtMs: number | null,
  probedResetsAtMs: number | null,
): ComputedTiming {
  const durationMs = spec.duration_hours * HOUR_MS;

  if (spec.kind === "calendar") {
    const anchorMs = Date.parse(spec.anchor_iso!);
    const periodIndex = Math.floor((nowMs - anchorMs) / durationMs);
    const windowStartMs = anchorMs + periodIndex * durationMs;
    const resetsAtMs = windowStartMs + durationMs;
    const remainingMs = Math.max(0, resetsAtMs - nowMs);
    return {
      windowStartMs,
      resetsAtMs,
      remainingHours: remainingMs / HOUR_MS,
      elapsedFraction: clampFraction((nowMs - windowStartMs) / durationMs),
      rolledOverSinceProbe: probedAtMs !== null && probedAtMs < windowStartMs,
    };
  }

  if (probedResetsAtMs === null || probedResetsAtMs <= 0) {
    return {
      windowStartMs: nowMs,
      resetsAtMs: nowMs + durationMs,
      remainingHours: spec.duration_hours,
      elapsedFraction: 0,
      rolledOverSinceProbe: false,
    };
  }

  if (probedResetsAtMs <= nowMs) {
    return {
      windowStartMs: probedResetsAtMs,
      resetsAtMs: nowMs + durationMs,
      remainingHours: spec.duration_hours,
      elapsedFraction: 0,
      rolledOverSinceProbe: true,
    };
  }

  const boundedRemainingMs = Math.min(durationMs, probedResetsAtMs - nowMs);
  return {
    windowStartMs: probedResetsAtMs - durationMs,
    resetsAtMs: probedResetsAtMs,
    remainingHours: boundedRemainingMs / HOUR_MS,
    elapsedFraction: clampFraction(1 - boundedRemainingMs / durationMs),
    rolledOverSinceProbe: false,
  };
}

export function computeCorridorCeiling(
  spec: WindowSpec,
  elapsedFraction: number,
): number {
  if (spec.pacing === "none") {
    return spec.hard_limit;
  }
  const linearPlusBurst = spec.target * elapsedFraction + spec.burst_allowance;
  return Math.min(spec.hard_limit, linearPlusBurst);
}