import { closeSync, openSync, readSync, statSync } from "node:fs";
import { AccountSpec, WindowSpec } from "../types.js";
import { NormalizedHookInput } from "./fuse-types.js";

const DEFAULT_FALLBACK_HOLD_MS = 30 * 60_000;

const NON_QUOTA_ERROR_CODES = new Set([
  "overloaded",
  "server_error",
  "invalid_request",
  "model_not_found",
  "max_output_tokens",
  "authentication_failed",
  "oauth_org_not_allowed",
  "cloud_credential_error",
]);

const TRANSIENT_OR_CONTEXT_RE =
  /\b(requests? per (?:minute|second)|tokens? per (?:minute|second)|input tokens per minute|output tokens per minute|rpm|tpm|itpm|otpm|overloaded|529|context (?:length|window)|max[_\s-]?output[_\s-]?tokens|prompt is too long)\b/i;

const QUOTA_EXHAUSTION_PATTERNS: RegExp[] = [
  /you(?:'ve| have) hit your (?:[\w-]+ )?limit/i,
  /out of (?:extra )?usage/i,
  /usage limit(?: (?:reached|exceeded|hit))?/i,
  /quota (?:exceeded|exhausted|reached|limit)/i,
  /exceeded your [\w\s-]*quota/i,
  /exhausted your (?:quota|capacity|usage|credits|allowance)/i,
  /resource_exhausted[\s\S]{0,120}(?:quota|capacity|usage|limit|allowance)/i,
  /(?:spending|spend) (?:cap|limit) (?:reached|exceeded)/i,
  /(?:monthly|weekly|daily|5-hour|five-hour|7-day|seven-day|session|plan|free usage) limit(?: (?:reached|exceeded|hit))?/i,
  /credit balance is too low|insufficient (?:credits|quota)|credits exhausted|freeusagelimiterror/i,
];

export interface DetectedQuotaExhaustion {
  windowIds: string[];
  resetsAtMs: number | null;
  fallbackHoldMs: number;
  summary: string;
}

function extractAnthropicText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown };
    if (typeof b.text === "string" && b.text.trim()) {
      parts.push(b.text.trim());
    }
  }
  return parts.join(" ");
}

/**
 * Inspects the tail of a session JSONL transcript for an unrecovered terminal
 * API error. Returns null if a normal assistant turn succeeded after the error.
 */
export function readLatestTerminalErrorFromTranscriptSync(
  transcriptPath: string | undefined,
  tailBytes: number = 64_000,
): { errorCode: string; detail: string } | null {
  if (!transcriptPath) return null;
  try {
    const st = statSync(transcriptPath);
    if (st.size === 0) return null;
    const start = Math.max(0, st.size - tailBytes);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    const fd = openSync(transcriptPath, "r");
    try {
      readSync(fd, buf, 0, len, start);
    } finally {
      closeSync(fd);
    }

    let latestError: { errorCode: string; detail: string } | null = null;
    const lines = buf.toString("utf8").split("\n");
    // If we sliced mid-line at `start > 0`, drop the partial first fragment.
    const startIdx = start > 0 ? 1 : 0;
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line.startsWith("{")) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const type = String(row.type ?? "");
      if (type === "assistant") {
        const isApiErr =
          row.isApiErrorMessage === true ||
          (typeof row.error === "string" && row.error.trim() !== "");
        if (isApiErr) {
          const msg = row.message as { content?: unknown } | undefined;
          latestError = {
            errorCode: typeof row.error === "string" ? row.error.trim() : "",
            detail: extractAnthropicText(msg?.content),
          };
        } else {
          // Session produced a normal assistant message after any earlier error.
          latestError = null;
        }
      } else if (type === "PLANNER_RESPONSE") {
        latestError = null;
      } else if (type === "error" || type === "ERROR") {
        const errField = row.error;
        const code =
          typeof errField === "string"
            ? errField
            : typeof (errField as { type?: unknown })?.type === "string"
              ? String((errField as { type?: unknown }).type)
              : "";
        const msg =
          typeof row.message === "string"
            ? row.message
            : typeof (errField as { message?: unknown })?.message === "string"
              ? String((errField as { message?: unknown }).message)
              : typeof row.content === "string"
                ? row.content
                : "";
        latestError = { errorCode: code.trim(), detail: msg.trim() };
      }
    }
    return latestError;
  } catch {
    return null;
  }
}

export function isOverQuotaFailure(
  errorCodeRaw: string,
  detailRaw: string,
): boolean {
  const code = errorCodeRaw.trim().toLowerCase();
  const combined = `${errorCodeRaw} ${detailRaw}`.trim();
  if (!combined) return false;

  if (NON_QUOTA_ERROR_CODES.has(code)) return false;
  if (TRANSIENT_OR_CONTEXT_RE.test(combined)) return false;

  if (code === "billing_error") return true;
  if (QUOTA_EXHAUSTION_PATTERNS.some((re) => re.test(combined))) {
    return true;
  }
  if (code === "rate_limit") {
    return true;
  }
  return false;
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function wallClockInZone(
  epochMs: number,
  timeZone: string | undefined,
): { month: number; day: number; hour: number; minute: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(epochMs);
    const map = new Map(parts.map((p) => [p.type, p.value]));
    const monStr = (map.get("month") ?? "").slice(0, 3).toLowerCase();
    const month = MONTH_INDEX[monStr];
    const day = Number(map.get("day"));
    const rawHour = Number(map.get("hour"));
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = Number(map.get("minute"));
    if (
      month === undefined ||
      !Number.isFinite(day) ||
      !Number.isFinite(hour) ||
      !Number.isFinite(minute)
    ) {
      return null;
    }
    return { month, day, hour, minute };
  } catch {
    return null;
  }
}

function resolveClockResetMs(params: {
  nowMs: number;
  month?: number;
  day?: number;
  hour24: number;
  minute: number;
  timeZone?: string;
}): number | null {
  const { nowMs, month, day, hour24, minute, timeZone } = params;
  // Step forward in 15-minute increments up to 8 days, then refine to the exact minute.
  const startMin = Math.ceil((nowMs + 60_000) / 60_000) * 60_000;
  const horizonMs = 8 * 24 * 3_600_000;
  for (let probe = startMin; probe <= startMin + horizonMs; probe += 15 * 60_000) {
    const wc = wallClockInZone(probe, timeZone);
    if (!wc) return null;
    const dayMatches =
      month === undefined ||
      day === undefined ||
      (wc.month === month && wc.day === day);
    if (!dayMatches) continue;
    if (wc.hour === hour24 && Math.abs(wc.minute - minute) <= 15) {
      const fineStart = Math.max(startMin, probe - 20 * 60_000);
      for (let m = fineStart; m <= probe + 20 * 60_000; m += 60_000) {
        const exact = wallClockInZone(m, timeZone);
        if (
          exact &&
          (month === undefined ||
            day === undefined ||
            (exact.month === month && exact.day === day)) &&
          exact.hour === hour24 &&
          exact.minute === minute
        ) {
          return m;
        }
      }
    }
  }
  return null;
}

export function parseQuotaResetFromText(
  text: string,
  nowMs: number,
): number | null {
  if (!text.trim()) return null;

  // 1. ISO-8601 timestamp (e.g. `2026-12-25T22:00:00Z` or with offset)
  const isoMatch = text.match(
    /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/,
  );
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]!);
    if (!Number.isNaN(parsed) && parsed > nowMs) {
      return parsed;
    }
  }

  // 2. Relative duration (e.g. `resets in 2h 15m`, `try again in 45 minutes`)
  const relMatch = text.match(
    /\b(?:resets?|retry|try again) (?:in|after)\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?\b/i,
  );
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3] || relMatch[4])) {
    const days = Number(relMatch[1] ?? 0);
    const hours = Number(relMatch[2] ?? 0);
    const mins = Number(relMatch[3] ?? 0);
    const secs = Number(relMatch[4] ?? 0);
    const deltaMs =
      ((days * 24 + hours) * 3600 + mins * 60 + secs) * 1000;
    if (deltaMs > 0) {
      return nowMs + deltaMs;
    }
  }

  // 3. Claude-style wall-clock reset: `resets 4pm (America/Chicago)` or `resets Dec 28, 10:30am (UTC)`
  const clockMatch = text.match(
    /\bresets(?:\s+at)?\s+(?:([A-Za-z]{3,9})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i,
  );
  if (clockMatch) {
    const monRaw = clockMatch[1]?.slice(0, 3).toLowerCase();
    const month = monRaw ? MONTH_INDEX[monRaw] : undefined;
    const day = clockMatch[2] ? Number(clockMatch[2]) : undefined;
    let hour = Number(clockMatch[3]);
    const minute = Number(clockMatch[4] ?? 0);
    const meridiem = clockMatch[5]!.toLowerCase();
    const tz = clockMatch[6]?.trim() || undefined;
    if (hour >= 1 && hour <= 12 && minute >= 0 && minute < 60) {
      if (meridiem === "pm" && hour !== 12) hour += 12;
      if (meridiem === "am" && hour === 12) hour = 0;
      const resolved = resolveClockResetMs({
        nowMs,
        month,
        day,
        hour24: hour,
        minute,
        timeZone: tz,
      });
      if (resolved !== null) return resolved;
    }
  }

  return null;
}

function selectExhaustedWindowSpecs(
  account: AccountSpec,
  activeWindowIds: string[],
  text: string,
): WindowSpec[] {
  if (account.windows.length === 0) return [];
  const active = account.windows.filter((w) => activeWindowIds.includes(w.id));
  const pool = active.length > 0 ? active : account.windows;

  if (/\b(7-day|7d|seven-day|weekly)\b/i.test(text)) {
    if (/\bopus\b/i.test(text)) {
      const opus = account.windows.filter((w) => /opus/i.test(w.id));
      if (opus.length > 0) return opus;
    }
    if (/\bsonnet\b/i.test(text)) {
      const sonnet = account.windows.filter((w) => /sonnet/i.test(w.id));
      if (sonnet.length > 0) return sonnet;
    }
    const weekly = pool.filter(
      (w) =>
        /7d|weekly/i.test(w.id) ||
        (w.duration_hours >= 140 && w.duration_hours <= 200),
    );
    if (weekly.length > 0) return weekly;
  }

  if (/\b(5-hour|5h|five-hour|session limit)\b/i.test(text)) {
    const shortWins = pool.filter(
      (w) => /5h/i.test(w.id) || w.duration_hours <= 8,
    );
    if (shortWins.length > 0) return shortWins;
  }

  if (/\b(monthly|billing[- ]cycle|spending cap|spend limit)\b/i.test(text)) {
    const monthly = pool.filter(
      (w) => /cycle|month/i.test(w.id) || w.duration_hours >= 600,
    );
    if (monthly.length > 0) return monthly;
  }

  // Default to the shortest active window so the account fuses immediately
  // without over-locking a 7-day bucket when the message didn't specify one.
  const sorted = [...pool].sort((a, b) => a.duration_hours - b.duration_hours);
  return sorted[0] ? [sorted[0]] : [];
}

export function detectHarnessQuotaExhaustion(params: {
  account: AccountSpec;
  activeWindowIds: string[];
  input: NormalizedHookInput;
  nowMs: number;
}): DetectedQuotaExhaustion | null {
  const { account, activeWindowIds, input, nowMs } = params;
  if (input.event !== "StopFailure" && input.event !== "Stop") {
    return null;
  }

  let errorCode = input.failureError?.trim() ?? "";
  let detail = input.failureDetails?.trim() ?? "";

  const shouldCheckTranscript =
    Boolean(input.transcriptPath) &&
    (input.event === "StopFailure" ||
      input.terminationReason === "ERROR" ||
      Boolean(errorCode) ||
      Boolean(detail) ||
      input.event === "Stop");

  if (shouldCheckTranscript) {
    const fromTranscript = readLatestTerminalErrorFromTranscriptSync(
      input.transcriptPath,
    );
    if (fromTranscript) {
      if (!errorCode) errorCode = fromTranscript.errorCode;
      if (!detail) detail = fromTranscript.detail;
      else if (
        fromTranscript.detail &&
        !detail.includes(fromTranscript.detail)
      ) {
        detail = `${detail} — ${fromTranscript.detail}`;
      }
    }
  }

  if (!isOverQuotaFailure(errorCode, detail)) {
    return null;
  }

  const combined = [errorCode, detail].filter(Boolean).join(": ");
  const matchedSpecs = selectExhaustedWindowSpecs(
    account,
    activeWindowIds,
    combined,
  );
  const shortestDurationMs =
    matchedSpecs.length > 0
      ? Math.min(...matchedSpecs.map((w) => w.duration_hours * 3_600_000))
      : DEFAULT_FALLBACK_HOLD_MS;
  const fallbackHoldMs = Math.min(shortestDurationMs, DEFAULT_FALLBACK_HOLD_MS);
  const resetsAtMs = parseQuotaResetFromText(combined, nowMs);

  return {
    windowIds: matchedSpecs.map((w) => w.id),
    resetsAtMs,
    fallbackHoldMs,
    summary: `harness reported quota exhausted (${combined.slice(0, 200)})`,
  };
}
