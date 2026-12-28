const MIN_HEADER_RATE_LIMIT_MS = 5_000;
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 5 * 60_000;
const MAX_BACKOFF_RATE_LIMIT_MS = 30 * 60_000;
const MAX_RATE_LIMIT_RETRY_MS = 24 * 3_600_000;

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

const positive = (ms: number): number | null => (Number.isFinite(ms) && ms > 0 ? ms : null);

const untilDate = (raw: string, nowMs: number): number | null => positive(Date.parse(raw) - nowMs);

/** A reset is a date, epoch ms, epoch seconds or plain seconds. */
function untilReset(raw: string, nowMs: number): number | null {
  if (!/^\d+(\.\d+)?$/.test(raw)) return untilDate(raw, nowMs);
  const num = Number(raw);
  if (num >= 1e12) return positive(num - nowMs);
  return positive(num >= 1e9 ? num * 1000 - nowMs : num * 1000);
}

/** How to read the wait from each header, the most exact first. */
const WAIT_HEADERS: [name: string, read: (raw: string, nowMs: number) => number | null][] = [
  ["retry-after-ms", (raw) => positive(Number(raw))],
  [
    "retry-after",
    (raw, nowMs) => (/^[+-]?\d+(\.\d+)?$/.test(raw) ? positive(Number(raw) * 1000) : untilDate(raw, nowMs)),
  ],
  ["anthropic-ratelimit-requests-reset", untilReset],
  ["anthropic-ratelimit-Unified-reset", untilReset],
  ["x-ratelimit-reset", untilReset],
  ["ratelimit-reset", untilReset],
];

/**
 * Extracts a positive retry wait duration (in ms) from HTTP 429 response headers.
 * Returns `null` when headers are missing, unparseable, or non-positive (such as
 * Anthropic's `/api/oauth/usage` `retry-after: 0`), so callers fall back to backoff.
 */
export function parseRetryAfterMs(
  headers: HeaderBag,
  nowMs: number = Date.now(),
): number | null {
  for (const [name, read] of WAIT_HEADERS) {
    const raw = readHeader(headers, name);
    const waitMs = raw === null ? null : read(raw, nowMs);
    if (waitMs !== null) return clampRetryMs(waitMs);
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
