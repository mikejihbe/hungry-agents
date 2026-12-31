import { whileHeld, writeFileAtomic } from "../files.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { type HungryPaths, resolveHungryPaths, toSafeFileSlug, hookReceiptFile } from "../paths.js";
import {
  computeRateLimitCooldownMs,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
} from "./rate-limit.js";
import { underLock } from "./file-lock.js";
import { isOnThisMachine, isProcessAlive, livePid, machineId } from "./processes.js";
import type {
    AccountQuotaFile,
    AccountRateLimitState,
    CapabilityTier,
    HarnessId,
    LeaseRecord,
    ProbeStatus,
    StoredWindowQuote,
} from "../types.js";

const LEASE_RETENTION_MS = 7 * 24 * 3600 * 1000;
/** How long one listing tries again, whatever number of leases is refused: a hook makes several. */
const LISTING_RETRY_MS = 250;

/** Whether a lease counts against its account's concurrency. */
export const isActiveLease = (lease: LeaseRecord): boolean => lease.state !== "EXITED" && !lease.between_accounts;

export function atomicWriteJson(targetPath: string, data: unknown): void {
  writeFileAtomic(targetPath, JSON.stringify(data, null, 2) + "\n");
}

/** Null when the file is missing or corrupt. One that cannot be read throws, since it may hold a lot. */
export function readStored<T>(filePath: string, retryUntil?: number): T | null {
  try {
    return JSON.parse(whileHeld(() => readFileSync(filePath, "utf8"), retryUntil)) as T;
  } catch (err) {
    if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export interface RecordWindowQuoteInput {
  account_id: string;
  window_id: string;
  probed_at_ms: number;
  utilization: number;
  resets_at_ms: number | null;
  duration_hours_hint?: number | undefined;
  raw_used?: number | null;
  raw_limit?: number | null;
  status: ProbeStatus;
  latency_ms: number;
  error_msg?: string | null | undefined;
}

export interface CreateLeaseInput {
  lease_id?: string;
  parent_lease_id?: string | null;
  account_id: string;
  cli: HarnessId;
  tier: CapabilityTier;
  model_id?: string | null | undefined;
  model_tier?: CapabilityTier | undefined;
  pid: number;
  pid_started?: string | undefined;
  host?: string;
  worktree_path: string;
  grace_remaining: number;
  now_ms?: number;
  /** Set for a lease that no process runs. */
  state?: "EXITED";
  ended_at_ms?: number;
}

function nextRateLimit(
  previous: AccountRateLimitState | null | undefined,
  nowMs: number,
  errorMsg?: string | null,
  retryAfterMs?: number | null,
): AccountRateLimitState {
  const consecutive = (previous?.consecutive_429s ?? 0) + 1;
  const { cooldownMs, source } = computeRateLimitCooldownMs(retryAfterMs, consecutive);
  return {
    limited_at_ms: nowMs,
    retry_at_ms: nowMs + cooldownMs,
    consecutive_429s: consecutive,
    retry_after_source: source,
    error_msg: errorMsg ?? previous?.error_msg ?? null,
  };
}

export function newLease({ now_ms: now = Date.now(), ...input }: CreateLeaseInput): LeaseRecord {
  return {
    state: "ACTIVE",
    started_at_ms: now,
    heartbeat_at_ms: now,
    ended_at_ms: null,
    exit_code: null,
    estimated_cached_tokens: 0,
    handoff_path: null,
    billed_message_ids: [],
    turns: [],
    ...input,
    lease_id: input.lease_id ?? randomUUID(),
    parent_lease_id: input.parent_lease_id ?? null,
    model_id: input.model_id ?? null,
    host: input.host ?? hostname(),
    machine: machineId(),
  };
}

/**
 * Filesystem state store:
 * - `quotas/<account-slug>.json` holds the latest probed reading per account.
 * - `leases/<lease-id>.json` is one agent session's, written by it and by its hooks.
 * - `handoffs/<lease-id>.md` holds per-lease handoff checkpoints without git dirtiness or single-file collisions.
 */
export class FsStateStore {
  constructor(readonly paths: HungryPaths = resolveHungryPaths()) {
    for (const dir of [paths.quotasDir, paths.leasesDir, paths.handoffsDir, paths.overageDir]) {
      mkdirSync(dir, { recursive: true });
    }
  }

  private quotaFilePath(accountId: string): string {
    return join(this.paths.quotasDir, `${toSafeFileSlug(accountId)}.json`);
  }

  private leaseFilePath(leaseId: string): string {
    return join(this.paths.leasesDir, `${toSafeFileSlug(leaseId)}.json`);
  }

  handoffFilePath(leaseId: string): string {
    return join(this.paths.handoffsDir, `${toSafeFileSlug(leaseId)}.md`);
  }

  getAccountQuotaFile(accountId: string): AccountQuotaFile | null {
    return readStored<AccountQuotaFile>(this.quotaFilePath(accountId));
  }

  getWindowQuote(accountId: string, windowId: string): StoredWindowQuote | null {
    const file = this.getAccountQuotaFile(accountId);
    return file?.windows[windowId] ?? null;
  }

  getActiveAccountRateLimit(
    accountId: string,
    nowMs: number = Date.now(),
  ): AccountRateLimitState | null {
    const file = this.getAccountQuotaFile(accountId);
    if (!file) return null;
    if (file.rate_limit && file.rate_limit.retry_at_ms > nowMs) {
      return file.rate_limit;
    }
    for (const q of Object.values(file.windows)) {
      if (q.status !== "rate_limited") continue;
      const retryAtMs = q.probed_at_ms + DEFAULT_RATE_LIMIT_BACKOFF_MS;
      if (retryAtMs > nowMs) {
        return {
          limited_at_ms: q.probed_at_ms,
          retry_at_ms: retryAtMs,
          consecutive_429s: 1,
          retry_after_source: "backoff",
          error_msg: q.error_msg ?? null,
        };
      }
    }
    return null;
  }

  /**
   * Drop what was learned with a previous sign-in: auth errors, and the probe
   * cooldown. Without this a throttled probe keeps reporting the old error.
   */
  forgetAuthFailure(accountId: string): void {
    if (!this.getAccountQuotaFile(accountId)) return;
    this.updateQuotaFile(accountId, (file) => {
      for (const [id, quote] of Object.entries(file.windows)) {
        if (quote.status === "auth_err") delete file.windows[id];
      }
      file.rate_limit = null;
      return 0;
    });
  }

  /**
   * Changes the account's stored quota, or a blank one for an account never
   * probed, with other writers held off. `change` returns when it learned it.
   */
  private updateQuotaFile(accountId: string, change: (file: AccountQuotaFile) => number): AccountQuotaFile {
    const path = this.quotaFilePath(accountId);
    return underLock(path, () => {
      const file = this.getAccountQuotaFile(accountId) ?? { account_id: accountId, updated_at_ms: 0, windows: {} };
      const learnedAtMs = change(file);
      file.updated_at_ms = Math.max(file.updated_at_ms, learnedAtMs);
      atomicWriteJson(path, file);
      return file;
    });
  }

  recordAccountRateLimit(
    accountId: string,
    params: { now_ms?: number; retry_after_ms?: number | null | undefined; error_msg?: string | null } = {},
  ): AccountRateLimitState {
    const nowMs = params.now_ms ?? Date.now();
    const file = this.updateQuotaFile(accountId, (quota) => {
      quota.rate_limit = nextRateLimit(quota.rate_limit, nowMs, params.error_msg, params.retry_after_ms);
      return nowMs;
    });
    return file.rate_limit!;
  }

  /** A harness said its quota is spent: hold these windows until they reset. */
  recordHarnessQuotaExhaustion(params: {
    account_id: string;
    window_ids: string[];
    resets_at_ms?: number | null;
    fallback_hold_ms?: number;
    error_msg?: string | null;
    now_ms?: number;
  }): AccountQuotaFile {
    const nowMs = params.now_ms ?? Date.now();
    return this.updateQuotaFile(params.account_id, (file) => {
      const resets = params.window_ids.map((id) => {
        const prev = file.windows[id];
        const known = [params.resets_at_ms, prev?.resets_at_ms].find((at) => at && at > nowMs);
        const resetsAtMs = known ?? nowMs + (params.fallback_hold_ms ?? 30 * 60_000);
        file.windows[id] = {
          window_id: id,
          probed_at_ms: nowMs,
          utilization: Math.max(1.0, prev?.utilization ?? 0),
          resets_at_ms: resetsAtMs,
          duration_hours_hint: prev?.duration_hours_hint,
          raw_used: 100,
          raw_limit: 100,
          status: "ok",
          latency_ms: 0,
          error_msg: params.error_msg ?? null,
        };
        return resetsAtMs;
    });
    if (resets.length > 0) {
      file.quota_exhausted_until_ms = Math.max(file.quota_exhausted_until_ms ?? 0, Math.min(...resets));
    }
    return nowMs;
    });
  }

  recordAccountQuotes(
    accountId: string,
    quotes: RecordWindowQuoteInput[],
    extraUsageEnabled?: boolean | null,
  ): AccountQuotaFile {
    return this.updateQuotaFile(accountId, (file) => {
      const probedAtMs = Math.max(file.updated_at_ms, ...quotes.map((q) => q.probed_at_ms)) || Date.now();

      for (const q of quotes) {
        const prev = file.windows[q.window_id];
        // A throttled probe says nothing about the window, so keep what we knew.
        if (q.status === "rate_limited" && prev) continue;
        const measured = q.status === "ok" ? q : prev;
        file.windows[q.window_id] = {
          window_id: q.window_id,
          probed_at_ms: q.probed_at_ms,
          utilization: measured?.utilization ?? 0,
          resets_at_ms: measured?.resets_at_ms ?? null,
          duration_hours_hint: q.duration_hours_hint ?? prev?.duration_hours_hint,
          raw_used: q.raw_used ?? null,
          raw_limit: q.raw_limit ?? null,
          status: q.status,
          latency_ms: q.latency_ms,
          error_msg: q.error_msg ?? null,
        };
      }

      const throttled = quotes.filter((q) => q.status === "rate_limited");
      if (throttled.length < quotes.length) {
        file.rate_limit = null;
        if (quotes.some((q) => q.status === "ok")) file.quota_exhausted_until_ms = null;
      } else if (throttled.length > 0) {
        const reason = throttled.findLast((q) => q.error_msg)?.error_msg;
        file.rate_limit = nextRateLimit(file.rate_limit, probedAtMs, reason);
      }
      if (extraUsageEnabled !== undefined) file.extra_usage_enabled = extraUsageEnabled;
      return probedAtMs;
    });
  }

  recordSnapshot(input: RecordWindowQuoteInput): void {
    this.recordAccountQuotes(input.account_id, [input]);
  }

  createLease(input: CreateLeaseInput): LeaseRecord {
    const lease = newLease(input);
    this.saveLease(lease);
    return lease;
  }

  getLease(leaseId: string): LeaseRecord | null {
    const lease = readStored<LeaseRecord>(this.leaseFilePath(leaseId));
    if (lease) lease.billed_message_ids ??= [];
    return lease;
  }

  /** Full lease id for an unambiguous prefix; anything else is returned as given. */
  expandLeaseId(ref: string): string {
    if (!ref || this.getLease(ref)) return ref;
    const hits = this.listAllLeases().filter((l) => l.lease_id.startsWith(ref));
    if (hits.length > 1) {
      throw new Error(`Lease prefix "${ref}" matches ${hits.length} leases`);
    }
    return hits[0]?.lease_id ?? ref;
  }

  saveLease(record: LeaseRecord): void {
    atomicWriteJson(this.leaseFilePath(record.lease_id), record);
  }

  /**
   * Applies `mutator` to the lease, again if another process wrote it meanwhile,
   * so it must only change the lease it is given. The lock is not held while it
   * runs, which lets it update a lease itself.
   */
  updateLease(
    leaseId: string,
    mutator: (lease: LeaseRecord) => void,
  ): LeaseRecord | null {
    const path = this.leaseFilePath(leaseId);
    for (;;) {
      const lease = this.getLease(leaseId);
      if (!lease) return null;
      const before = JSON.stringify(lease);
      mutator(lease);
      const saved = underLock(path, () => {
        if (JSON.stringify(this.getLease(leaseId)) !== before) return false;
        this.saveLease(lease);
        return true;
      });
      if (saved) return lease;
    }
  }

  recordOptimisticTurnOnLease(params: {
    lease_id: string;
    window_ids: string[];
    delta_utilization: number;
    est_tokens?: number;
    now_ms?: number;
  }): LeaseRecord | null {
    const now = params.now_ms ?? Date.now();
    const estTokens = params.est_tokens ?? 6000;
    return this.updateLease(params.lease_id, (lease) => {
      lease.heartbeat_at_ms = now;
      lease.estimated_cached_tokens += estTokens;
      if (params.delta_utilization > 0 && params.window_ids.length > 0) {
        lease.turns.push({
          at_ms: now,
          delta_utilization: params.delta_utilization,
          window_ids: params.window_ids,
          est_tokens: estTokens,
        });
      }
    });
  }

  listAllLeases(): LeaseRecord[] {
    if (!existsSync(this.paths.leasesDir)) return [];
    const retryUntil = Date.now() + LISTING_RETRY_MS;
    return readdirSync(this.paths.leasesDir)
      .filter((entry) => entry.endsWith(".json"))
      .flatMap((entry) => {
        try {
          return readStored<LeaseRecord>(join(this.paths.leasesDir, entry), retryUntil) ?? [];
        } catch {
          // One lease nobody can read must not hide the others.
          return [];
        }
      });
  }

  reapDeadLeases(
    nowMs: number = Date.now(),
    livenessFn: (pid: number) => boolean = isProcessAlive,
  ): number {
    let reaped = 0;
    for (const lease of this.listAllLeases()) {
      if (lease.state !== "EXITED" && !livePid(lease, livenessFn) && isOnThisMachine(lease)) {
        const now = this.updateLease(lease.lease_id, (l) => {
          // Resumed since we read it.
          if (l.pid !== lease.pid) return;
          l.state = "EXITED";
          l.ended_at_ms = nowMs;
          l.exit_code = -1;
        });
        if (now?.pid === lease.pid) reaped += 1;
      } else if (
        lease.state === "EXITED" &&
        lease.ended_at_ms !== null &&
        nowMs - lease.ended_at_ms > LEASE_RETENTION_MS
      ) {
        rmSync(this.leaseFilePath(lease.lease_id), { force: true });
        rmSync(hookReceiptFile(this.paths, lease.lease_id), { force: true });
      }
    }
    return reaped;
  }

  getActiveLeases(accountId?: string): LeaseRecord[] {
    return this.listAllLeases()
      .filter(
(l) => isActiveLease(l) && (accountId === undefined || l.account_id === accountId))
      .sort((a, b) => b.started_at_ms - a.started_at_ms);
  }

  /**
   * Returns the warmest recent lease in `worktreePath` within `cacheTtlMs`
   * so we can compute prompt-cache breakeven stickiness accurately.
   */
  getWarmCacheContextForWorktree(params: {
    worktreePath: string;
    nowMs: number;
    cacheTtlMs: number;
    cli?: HarnessId | undefined;
  }): { accountId: string; cachedTokens: number; idleMs: number } | null {
    const idleMs = (lease: LeaseRecord) => Math.max(0, params.nowMs - lease.heartbeat_at_ms);
    const [warmest] = this.listAllLeases()
      .filter(
        (l) =>
          l.worktree_path === params.worktreePath &&
          (!params.cli || l.cli === params.cli) &&
          idleMs(l) <= params.cacheTtlMs,
      )
      .sort((a, b) => idleMs(a) - idleMs(b));
    if (!warmest) return null;
    return {
      accountId: warmest.account_id,
      cachedTokens: Math.max(warmest.estimated_cached_tokens, 20_000),
      idleMs: idleMs(warmest),
    };
  }

  listUnclaimedHandoffs(worktreePath?: string): LeaseRecord[] {
    return this.listAllLeases()
      .filter(
        (l) =>
          l.handoff_path !== null &&
          existsSync(l.handoff_path) &&
          (worktreePath === undefined || l.worktree_path === worktreePath),
      )
      .sort((a, b) => (b.ended_at_ms ?? b.heartbeat_at_ms) - (a.ended_at_ms ?? a.heartbeat_at_ms));
  }
}
