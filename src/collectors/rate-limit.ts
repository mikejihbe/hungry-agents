export const MIN_HEADER_RATE_LIMIT_MS = 5_000;
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 5 * 60_000;
export const MAX_BACKOFF_RATE_LIMIT_MS = 30 * 60_000;
export const MAX_RATE_LIMIT_RETRY_MS = 24 * 3_600_000;

export type HeaderBag =
  | Headers
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>
  | null
  | undefined;

function readHeader(headers: HeaderBag, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const val = (headers as { get(k: string): string | null }).get(name);
    return typeof val === "string" && val.trim() !== "" ? val.trim() : null;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(
    headers as Record<string, string | string[] | undefined>,
  )) {
    if (k.toLowerCase() !== target) continue;
    const raw = Array.isArray(v) ? v[0] : v;
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
  }
  return null;
}

function clampRetryMs(ms: number): number {
  return Math.min(
    MAX_RATE_LIMIT_RETRY_MS,
    Math.max(MIN_HEADER_RATE_LIMIT_MS, Math.round(ms)),
  );
}

/**
 * Extracts a positive retry wait duration (in ms) from HTTP 429 response headers.
 * Returns `null` when headers are missing, unparseable, or non-positive (such as
 * Anthropic's `/api/oauth/usage` `retry-after: 0`), so callers fall back to backoff.
 */
export function parseRetryAfterMs(
  headers: HeaderBag,
  nowMs: number = Date.now(),
): number | null {
  const retryAfterMsRaw = readHeader(headers, "retry-after-ms");
  if (retryAfterMsRaw !== null) {
    const ms = Number(retryAfterMsRaw);
    if (Number.isFinite(ms) && ms > 0) {
      return clampRetryMs(ms);
    }
  }

  const retryAfterRaw = readHeader(headers, "retry-after");
  if (retryAfterRaw !== null) {
    if (/^[+-]?\d+(\.\d+)?$/.test(retryAfterRaw)) {
      const sec = Number(retryAfterRaw);
      if (Number.isFinite(sec) && sec > 0) {
        return clampRetryMs(sec * 1000);
      }
      // `retry-after: 0` or negative gives no usable window; check other reset headers.
    } else {
      const parsedDate = Date.parse(retryAfterRaw);
      if (!Number.isNaN(parsedDate) && parsedDate > nowMs) {
        return clampRetryMs(parsedDate - nowMs);
      }
    }
  }

  for (const resetHeader of [
    "anthropic-ratelimit-requests-reset",
    "anthropic-ratelimit-Unified-reset",
    "x-ratelimit-reset",
    "ratelimit-reset",
  ]) {
    const raw = readHeader(headers, resetHeader);
    if (raw === null) continue;
    if (/^\d+(\.\d+)?$/.test(raw)) {
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0) continue;
      if (num >= 1e12) {
        if (num > nowMs) return clampRetryMs(num - nowMs);
      } else if (num >= 1e9) {
        const atMs = num * 1000;
        if (atMs > nowMs) return clampRetryMs(atMs - nowMs);
      } else {
        return clampRetryMs(num * 1000);
      }
    } else {
      const parsed = Date.parse(raw);
      if (!Number.isNaN(parsed) && parsed > nowMs) {
        return clampRetryMs(parsed - nowMs);
      }
    }
  }

  return null;
}

export function computeRateLimitCooldownMs(
  retryAfterMs: number | null | undefined,
  consecutive429s: number = 1,
): { cooldownMs: number; source: "header" | "backoff" } {
  if (
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0
  ) {
    return {
      cooldownMs: clampRetryMs(retryAfterMs),
      source: "header",
    };
  }
  const exp = Math.max(0, Math.min(6, consecutive429s - 1));
  const backoff = Math.min(
    MAX_BACKOFF_RATE_LIMIT_MS,
    DEFAULT_RATE_LIMIT_BACKOFF_MS * Math.pow(2, exp),
  );
  return {
    cooldownMs: backoff,
    source: "backoff",
  };
}

export function formatRetryCountdown(retryAtMs: number, nowMs: number): string {
  const sec = Math.max(1, Math.ceil((retryAtMs - nowMs) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.ceil(sec / 60)}m`;
  return `${(sec / 3600).toFixed(1).replace(/\.0$/, "")}h`;
}
