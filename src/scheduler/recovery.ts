import { setTimeout as delay } from "node:timers/promises";
import type {
    CandidateEvaluation,
    HungryConfig,
    RoutingResult,
    WindowEvaluation,
} from "../types.js";
import { tierRank } from "./engine.js";
import { ROUTING_PROBE_MIN_INTERVAL_SEC } from "./probe-refresh.js";

/** Longest between looks: an account can free up before anything said it would. */
const RETRY_MS = ROUTING_PROBE_MIN_INTERVAL_SEC * 1000;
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

/** One look at the accounts. */
interface Look {
  config: HungryConfig;
  /** The time the routing was judged at. */
  decidedAtMs: number;
  nowMs: number;
  waiting: boolean;
}

function windowRecovery(
  w: WindowEvaluation,
  accountId: string,
  { config, decidedAtMs, nowMs, waiting }: Look,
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
  // With no reset time from the provider, the engine counts a whole window from now.
  const unknownReset =
    spec?.kind === "rolling" && w.resets_at_ms === decidedAtMs + spec.duration_hours * 3_600_000;
  if (
    (w.probe_status !== "ok" && w.probe_status !== "rate_limited") ||
    stale ||
    unknownReset ||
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

function accountRecovery(c: CandidateEvaluation, look: Look): Recovery | null {
  const { nowMs } = look;
  if (c.disqualify_reason?.startsWith("active leases") || c.windows.length === 0) {
    // Scope rules never lift by waiting; a busy, unreachable or unreadable account may.
    const passing = /^(active leases|local server|its quota could not be read)/;
    return passing.test(c.disqualify_reason ?? "")
      ? { atMs: nowMs + RETRY_MS, accountId: c.account_id, expected: false }
      : null;
  }
  let latest: Recovery | null = null;
  for (const w of c.windows) {
    if (w.eligible) continue;
    const at = windowRecovery(w, c.account_id, look);
    if (!at) return null;
    if (!latest || at.atMs > latest.atMs) {
      latest = { ...at, accountId: c.account_id };
    }
  }
  return latest;
}

/**
 * When some account should be usable again, and when to look next; null if
 * waiting cannot help. `heldUntil` keeps an account out even if its meter looks fine.
 */
function nextRecovery(
  routing: RoutingResult,
  config: HungryConfig,
  nowMs: number,
  heldUntil: Map<string, number> = new Map(),
  waiting: boolean,
): { recovery: Recovery; lookAtMs: number } | null {
  const look = { config, decidedAtMs: routing.decided_at_ms, nowMs, waiting };
  const found: Recovery[] = [];
  for (const c of routing.candidates) {
    const held = heldUntil.get(c.account_id) ?? 0;
    let at = c.eligible ? null : accountRecovery(c, look);
    if (held > nowMs && (c.eligible || (at && at.atMs < held))) {
      at = { atMs: held, accountId: c.account_id, expected: false };
    }
    if (at) found.push(at);
  }
  found.sort((a, b) => a.atMs - b.atMs);
  const soonest = found[0];
  if (!soonest) return null;
  // A time quota returns says more than another look at something that may never come back.
  return { recovery: found.find((r) => r.expected) ?? soonest, lookAtMs: Math.min(soonest.atMs, nowMs + RETRY_MS) };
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

function waitMessage({ expected, atMs, accountId }: Recovery, lookAtMs: number, nowMs: number): string {
  const until = (ms: number) => `in ${formatDuration(ms - nowMs)} at ${formatClock(ms, nowMs)}`;
  return expected
    ? `no quota available, ${accountId} regains quota ${until(atMs)}; checking every ${formatDuration(RETRY_MS)} until then`
    : `no quota available, checking again ${until(lookAtMs)} to see whether ${accountId} is usable`;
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
  /** Called before the first sleep, and when a sign-in is refused during the wait. */
  onWait?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

/** What a wait has said so far. */
interface Said {
  /** What the last wait message was about; unset until the wait starts. */
  recovery?: Recovery;
  /** Accounts whose sign-in is refused. */
  refused: Set<string>;
}

/** Names each sign-in refused during the wait; the first look's are listed with the rest. */
function reportRefused(params: WaitForAccountParams, routing: RoutingResult, { recovery, refused }: Said): void {
  for (const c of routing.candidates) {
    const reason = c.windows.find((w) => w.probe_status === "auth_err")?.disqualify_reason;
    if (!reason) {
      if (c.windows.some((w) => w.probe_status === "ok")) refused.delete(c.account_id);
      continue;
    }
    if (recovery && !refused.has(c.account_id)) {
      const line = `${c.account_id}: ${reason}`;
      params.log(line);
      params.onWait?.(line);
    }
    refused.add(c.account_id);
  }
}

/** Logs why the wait began, then only news, so that a long wait is not repeated at every look. */
function report(
  params: WaitForAccountParams,
  routing: RoutingResult,
  { recovery, lookAtMs }: { recovery: Recovery; lookAtMs: number },
  nowMs: number,
  said: Said,
): void {
  reportRefused(params, routing, said);
  const before = said.recovery;
  const message = waitMessage(recovery, lookAtMs, nowMs);
  if (!before) {
    params.log(`no account can take this now:${describeCandidates(routing)}`);
    params.onWait?.(message);
  }
  // Reset times differ by a little from one reading to the next.
  const news =
    before?.accountId !== recovery.accountId ||
    before.expected !== recovery.expected ||
    (recovery.expected && Math.abs(recovery.atMs - before.atMs) >= 60_000);
  if (!news) return;
  params.log(message);
  said.recovery = recovery;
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

/** Preferences only break ties at the best runnable tier. */
export function atBestTier(eligible: CandidateEvaluation[]): CandidateEvaluation[] {
  const best = eligible[0];
  return best ? eligible.filter((c) => tierRank(c) === tierRank(best)) : eligible;
}

/** Routes until an account can take the work; null if none ever will by waiting. */
export async function waitForAccount(
  params: WaitForAccountParams,
): Promise<{ candidate: CandidateEvaluation | null; routing: RoutingResult }> {
  const now = params.now ?? Date.now;
  const sleep = params.sleep ?? delay;
  const said: Said = { refused: new Set() };
  for (;;) {
    const routing = await params.route();
    const at = now();
    const eligible = routing.candidates.filter(
      (c) => c.eligible && (params.heldUntil?.get(c.account_id) ?? 0) <= at,
    );
    const candidate = params.pick(atBestTier(eligible)) ?? eligible[0];
    if (candidate) return { candidate, routing };

    const next = nextRecovery(routing, params.config, at, params.heldUntil, said.recovery !== undefined);
    if (!next) return { candidate: null, routing };
    report(params, routing, next, at, said);
    await sleepUntil(next.lookAtMs, now, sleep);
  }
}
