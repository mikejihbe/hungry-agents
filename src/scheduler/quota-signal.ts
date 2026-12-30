import { requiresUsageCredits } from "../collectors/claude-model-access.js";
import { readJsonLinesTail } from "../jsonl.js";
import type { AccountSpec, WindowSpec } from "../types.js";
import type { NormalizedHookInput } from "./rollover-types.js";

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

interface DetectedQuotaExhaustion {
  windowIds: string[];
  resetsAtMs: number | null;
  fallbackHoldMs: number;
  summary: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function messageText(content: unknown): string {
  if (!Array.isArray(content)) return text(content);
  return content.map((block) => text((block as { text?: unknown } | null)?.text)).filter(Boolean).join(" ");
}

/** The API error a session transcript ends on, or null when a normal turn followed it. */
function readTerminalError(transcriptPath: string): { errorCode: string; detail: string } | null {
  let latest: { errorCode: string; detail: string } | null = null;
  for (const row of readJsonLinesTail(transcriptPath, 64_000)) {
    const providerError = [text(row["api_error_code"]), text(row["api_error"])].filter(Boolean).join(" ");
    if (row["type"] === "assistant" && (row["isApiErrorMessage"] === true || text(row["error"]))) {
      const message = row["message"] as { content?: unknown } | undefined;
      latest = { errorCode: text(row["error"]), detail: [messageText(message?.content), providerError].join(" ").trim() };
    } else if (row["type"] === "assistant" || row["type"] === "PLANNER_RESPONSE") {
      latest = null;
    } else if (row["type"] === "error" || row["type"] === "ERROR") {
      const error = row["error"] as { type?: unknown; message?: unknown } | string | undefined;
      const nested = typeof error === "object" ? error : undefined;
      latest = {
        errorCode: text(nested ? nested.type : error),
        detail: [text(row["message"] ?? nested?.message ?? row["content"]), providerError].join(" ").trim(),
      };
    }
  }
  return latest;
}

function isOverQuotaFailure(errorCode: string, detail: string): boolean {
  const code = errorCode.toLowerCase();
  const combined = `${errorCode} ${detail}`.trim();
  if (NON_QUOTA_ERROR_CODES.has(code) || TRANSIENT_OR_CONTEXT_RE.test(combined) || requiresUsageCredits(combined)) {
    return false;
  }
  return (
    code === "billing_error" ||
    code === "rate_limit" ||
    QUOTA_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(combined))
  );
}

/** The next time a wall clock in `timeZone` shows this time, within eight days. */
function nextClockTime(
  nowMs: number,
  target: { month?: string | undefined; day?: string | undefined; hour: number; minute: number },
  timeZone?: string,
): number | null {
  let clock: Intl.DateTimeFormat;
  try {
    clock = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
  } catch {
    return null; // not a zone this system knows
  }
  const start = (Math.floor(nowMs / 60_000) + 1) * 60_000;
  for (let at = start; at <= start + 8 * 24 * 3_600_000; at += 60_000) {
    const shown = Object.fromEntries(clock.formatToParts(at).map((p) => [p.type, p.value]));
    const rightDay =
      !target.month || !target.day || (shown["month"]?.toLowerCase() === target.month && shown["day"] === target.day);
    if (rightDay && Number(shown["hour"]) === target.hour && Number(shown["minute"]) === target.minute) return at;
  }
  return null;
}

export function parseQuotaResetFromText(text: string, nowMs: number): number | null {
  // `2026-12-25T22:00:00Z`, or with an offset
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  const isoMs = iso ? Date.parse(iso[1]!) : Number.NaN;
  if (isoMs > nowMs) return isoMs;

  // `resets in 2h 15m`, `try again in 45 minutes`
  const relative = text.match(
    /\b(?:resets?|retry|try again) (?:in|after)\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?\b/i,
  );
  const [days, hours, minutes, seconds] = (relative?.slice(1) ?? []).map((n) => Number(n ?? 0));
  const waitMs = relative ? (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1000 : 0;
  if (waitMs > 0) return nowMs + waitMs;

  // Claude's `resets 4pm (America/Chicago)` or `resets Dec 28, 10:30am (UTC)`
  const clock = text.match(
    /\bresets(?:\s+at)?\s+(?:([A-Za-z]{3,9})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i,
  );
  if (!clock) return null;
  const [, month, day, hour, minute = "0", meridiem, timeZone] = clock;
  if (Number(hour) < 1 || Number(hour) > 12 || Number(minute) > 59) return null;
  return nextClockTime(
    nowMs,
    {
      month: month?.slice(0, 3).toLowerCase(),
      day: day && String(Number(day)),
      hour: (Number(hour) % 12) + (meridiem!.toLowerCase() === "pm" ? 12 : 0),
      minute: Number(minute),
    },
    timeZone?.trim() || undefined,
  );
}

/** Which windows a message means, by the period it names. */
const NAMED_PERIODS: { said: RegExp; matches: (w: WindowSpec) => boolean }[] = [
  {
    said: /\b(7-day|7d|seven-day|weekly)\b/i,
    matches: (w) => /7d|weekly/i.test(w.id) || (w.duration_hours >= 140 && w.duration_hours <= 200),
  },
  {
    said: /\b(5-hour|5h|five-hour|session limit)\b/i,
    matches: (w) => /5h/i.test(w.id) || w.duration_hours <= 8,
  },
  {
    said: /\b(monthly|billing[- ]cycle|spending cap|spend limit)\b/i,
    matches: (w) => /cycle|month/i.test(w.id) || w.duration_hours >= 600,
  },
];

function exhaustedWindows(account: AccountSpec, activeWindowIds: string[], message: string): WindowSpec[] {
  const active = account.windows.filter((w) => activeWindowIds.includes(w.id));
  const pool = active.length > 0 ? active : account.windows;
  if (NAMED_PERIODS[0]!.said.test(message)) {
    for (const model of ["opus", "sonnet"]) {
      const own = account.windows.filter((w) => w.id.toLowerCase().includes(model));
      if (new RegExp(`\\b${model}\\b`, "i").test(message) && own.length > 0) return own;
    }
  }
  for (const { said, matches } of NAMED_PERIODS) {
    const named = said.test(message) ? pool.filter(matches) : [];
    if (named.length > 0) return named;
  }
  // The shortest window stops the account now without holding a weekly one
  // that the message did not mention.
  return [...pool].sort((a, b) => a.duration_hours - b.duration_hours).slice(0, 1);
}

/** Reads a turn's ending for the provider saying this account is out of quota. */
export function detectHarnessQuotaExhaustion(params: {
  account: AccountSpec;
  activeWindowIds: string[];
  input: NormalizedHookInput;
  nowMs: number;
}): DetectedQuotaExhaustion | null {
  const { account, activeWindowIds, input, nowMs } = params;
  if (input.event !== "StopFailure" && input.event !== "Stop") return null;

  const logged = input.transcriptPath ? readTerminalError(input.transcriptPath) : null;
  const errorCode = input.failureError?.trim() || logged?.errorCode || "";
  const reported = input.failureDetails?.trim() ?? "";
  const extra = logged?.detail && !reported.includes(logged.detail) ? logged.detail : "";
  const detail = [reported, extra].filter(Boolean).join(" — ");
  if (!isOverQuotaFailure(errorCode, detail)) return null;

  const message = [errorCode, detail].filter(Boolean).join(": ");
  const windows = exhaustedWindows(account, activeWindowIds, message);
  return {
    windowIds: windows.map((w) => w.id),
    resetsAtMs: parseQuotaResetFromText(message, nowMs),
    fallbackHoldMs: Math.min(DEFAULT_FALLBACK_HOLD_MS, ...windows.map((w) => w.duration_hours * 3_600_000)),
    summary: `harness reported quota exhausted (${message.slice(0, 200)})`,
  };
}
