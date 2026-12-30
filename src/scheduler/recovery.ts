import { setTimeout as delay } from "node:timers/promises";
import type {
    CandidateEvaluation,
    HungryConfig,
    RoutingResult,
    WindowEvaluation,
} from "../types.js";

/** Longest between looks: an account can free up before anything said it would. */
const RETRY_MS = 5 * 60_000;
/** Providers reset a little after the time they report. */
const RESET_PADDING_MS = 30_000;
/** Longest single sleep, so a laptop that slept through the wake time notices. */
const SLICE_MS = 30_000;

interface Recovery {
  atMs: number;
  accountId: string;
  /** False when we can only look again, not say that quota will be back. */
  expected: boolean;
}

function windowRecovery(
  w: WindowEvaluation,
  config: HungryConfig,
  accountId: string,
  nowMs: number,
  waiting: boolean,
): { atMs: number; expected: boolean } | null {
  // A refused sign-in can pass, so it ends no wait that has already started.
  if (w.probe_status === "auth_err" && !waiting) return null;
  const spec = config.accounts
    .find((a) => a.id === accountId)
    ?.windows.find((s) => s.id === w.window_id);
  const stale =
    w.probe_status !== "rate_limited" &&
    w.probe_age_sec !== null &&
    w.probe_age_sec > config.defaults.max_probe_staleness_sec;
  if (
    (w.probe_status !== "ok" && w.probe_status !== "rate_limited") ||
    stale ||
    !spec
  ) {
    return { atMs: nowMs + RETRY_MS, expected: false };
  }

  let atMs = w.resets_at_ms + RESET_PADDING_MS;
  if (w.effective_utilization < w.hard_limit) {
    // Only ahead of pace: it comes back once elapsed time catches up.
    const needed =
      (w.effective_utilization - spec.burst_allowance) / spec.target;
    const durationMs = spec.duration_hours * 3_600_000;
    if (needed < 1) {
      atMs = Math.min(
        atMs,
        w.resets_at_ms - durationMs + needed * durationMs + RESET_PADDING_MS,
      );
    }
  }
  return { atMs: Math.max(atMs, nowMs + RESET_PADDING_MS), expected: true };
}

function accountRecovery(
  c: CandidateEvaluation,
  config: HungryConfig,
  nowMs: number,
  waiting: boolean,
): Recovery | null {
  if (c.disqualify_reason?.startsWith("active leases") || c.windows.length === 0) {
    // Scope rules never lift by waiting; a busy or unreachable account may.
    const passing =
      c.disqualify_reason?.startsWith("active leases") ||
      c.disqualify_reason?.startsWith("local server");
    return passing
      ? { atMs: nowMs + RETRY_MS, accountId: c.account_id, expected: false }
      : null;
  }
  let latest: Recovery | null = null;
  for (const w of c.windows) {
    if (w.eligible) continue;
    const at = windowRecovery(w, config, c.account_id, nowMs, waiting);
    if (!at) return null;
    if (!latest || at.atMs > latest.atMs) {
      latest = { ...at, accountId: c.account_id };
    }
  }
  return latest;
}

/**
 * The first moment some account should be usable again, or null if waiting
 * cannot help. `heldUntil` keeps an account out even if its meter looks fine.
 */
function nextRecovery(
  routing: RoutingResult,
  config: HungryConfig,
  nowMs: number,
  heldUntil: Map<string, number> = new Map(),
  waiting: boolean,
): Recovery | null {
  let best: Recovery | null = null;
  for (const c of routing.candidates) {
    const held = heldUntil.get(c.account_id) ?? 0;
    let at = c.eligible ? null : accountRecovery(c, config, nowMs, waiting);
    if (held > nowMs && (c.eligible || (at && at.atMs < held))) {
      at = { atMs: held, accountId: c.account_id, expected: false };
    }
    if (at && (!best || at.atMs < best.atMs)) best = at;
  }
  return best;
}

function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m`;
}

/** `10:56PM PDT`, with the weekday when that is not today. */
function formatClock(atMs: number, nowMs: number, timeZone?: string): string {
  const format = (ms: number, options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat("en-US", { timeZone, ...options }).format(ms);
  const time = format(atMs, {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).replace(/\s(?=[AP]M)/, "");
  const day = { year: "numeric", month: "numeric", day: "numeric" } as const;
  return format(atMs, day) === format(nowMs, day)
    ? time
    : `${format(atMs, { weekday: "short" })} ${time}`;
}

function waitMessage(recovery: Recovery, nowMs: number): string {
  const when = `in ${formatDuration(recovery.atMs - nowMs)} at ${formatClock(recovery.atMs, nowMs)}`;
  return recovery.expected
    ? `no quota available, ${recovery.accountId} regains quota ${when}; checking every ${formatDuration(RETRY_MS)} until then`
    : `no quota available, checking again ${when} to see whether ${recovery.accountId} is usable`;
}

export function describeCandidates(routing: RoutingResult): string {
  return (
    routing.candidates
      .map((c) => `\n  - ${c.account_id}: ${c.disqualify_reason ?? "ineligible"}`)
      .join("") || " none are configured."
  );
}

export interface WaitForAccountParams {
  config: HungryConfig;
  route: () => Promise<RoutingResult>;
  pick: (eligible: CandidateEvaluation[]) => CandidateEvaluation | undefined;
  /** Accounts to leave alone until the given time. */
  heldUntil?: Map<string, number>;
  log: (line: string) => void;
  /** Called once, before the first sleep. */
  onWait?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * Logs why the wait began, then only news, so that a long wait is not repeated at
 * every look. Returns what this message was about.
 */
function report(
  params: WaitForAccountParams,
  routing: RoutingResult,
  recovery: Recovery,
  nowMs: number,
  before: string | undefined,
): string {
  const message = waitMessage(recovery, nowMs);
  if (before === undefined) {
    params.log(`no account can take this now:${describeCandidates(routing)}`);
    params.onWait?.(message);
  }
  const about = recovery.expected ? `${recovery.accountId} ${recovery.atMs}` : recovery.accountId;
  if (about !== before) params.log(message);
  return about;
}

async function sleepUntil(
  untilMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<unknown>,
): Promise<void> {
  for (let left = untilMs - now(); left > 0; left = untilMs - now()) {
    await sleep(Math.min(SLICE_MS, left));
  }
}

/** Routes until an account can take the work; null if none ever will by waiting. */
export async function waitForAccount(
  params: WaitForAccountParams,
): Promise<{ candidate: CandidateEvaluation | null; routing: RoutingResult }> {
  const now = params.now ?? Date.now;
  const sleep = params.sleep ?? delay;
  /** What the last message was about; unset until the wait starts. */
  let said: string | undefined;
  for (;;) {
    const routing = await params.route();
    const at = now();
    const eligible = routing.candidates.filter(
      (c) => c.eligible && (params.heldUntil?.get(c.account_id) ?? 0) <= at,
    );
    const candidate = params.pick(eligible) ?? eligible[0];
    if (candidate) return { candidate, routing };

    const recovery = nextRecovery(routing, params.config, at, params.heldUntil, said !== undefined);
    if (!recovery) return { candidate: null, routing };
    said = report(params, routing, recovery, at, said);
    await sleepUntil(Math.min(recovery.atMs, at + RETRY_MS), now, sleep);
  }
}
