import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { HungryPaths, resolveHungryPaths, toSafeFileSlug } from "../paths.js";
import {
  computeRateLimitCooldownMs,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
} from "../collectors/rate-limit.js";
import {
  AccountQuotaFile,
  AccountRateLimitState,
  CapabilityTier,
  HarnessId,
  LeaseRecord,
  LeaseState,
  ProbeStatus,
  StoredWindowQuote,
} from "../types.js";

const LEASE_RETENTION_MS = 7 * 24 * 3600 * 1000;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function atomicWriteJson(targetPath: string, data: unknown): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmpPath, targetPath);
}

function safeReadJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export interface RecordWindowQuoteInput {
  account_id: string;
  window_id: string;
  probed_at_ms: number;
  utilization: number;
  resets_at_ms: number | null;
  duration_hours_hint?: number;
  raw_used?: number | null;
  raw_limit?: number | null;
  status: ProbeStatus;
  latency_ms: number;
  error_msg?: string | null;
  extra_usage_enabled?: boolean | null;
}

export interface CreateLeaseInput {
  lease_id?: string;
  parent_lease_id?: string | null;
  account_id: string;
  cli: HarnessId;
  tier: CapabilityTier;
  model_id?: string | null;
  pid: number;
  host?: string;
  worktree_path: string;
  grace_remaining: number;
  now_ms?: number;
}

/**
 * Lock-free filesystem state store:
 * - `quotas/<account-slug>.json` holds the latest probed reading per account.
 * - `leases/<lease-id>.json` is owned exclusively by a single agent session PID.
 * - `handoffs/<lease-id>.md` holds per-lease handoff checkpoints without git dirtiness or single-file collisions.
 */
export class FsStateStore {
  constructor(readonly paths: HungryPaths = resolveHungryPaths()) {
    mkdirSync(this.paths.quotasDir, { recursive: true });
    mkdirSync(this.paths.leasesDir, { recursive: true });
    mkdirSync(this.paths.handoffsDir, { recursive: true });
    mkdirSync(this.paths.overageDir, { recursive: true });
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
    return safeReadJson<AccountQuotaFile>(this.quotaFilePath(accountId));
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
    const file = this.getAccountQuotaFile(accountId);
    if (!file) return;
    for (const [id, quote] of Object.entries(file.windows)) {
      if (quote.status === "auth_err") delete file.windows[id];
    }
    file.rate_limit = null;
    atomicWriteJson(this.quotaFilePath(accountId), file);
  }

  recordAccountRateLimit(
    accountId: string,
    params: {
      now_ms?: number;
      retry_after_ms?: number | null;
      error_msg?: string | null;
    } = {},
  ): AccountRateLimitState {
    const nowMs = params.now_ms ?? Date.now();
    const existing = this.getAccountQuotaFile(accountId) ?? {
      account_id: accountId,
      updated_at_ms: 0,
      windows: {},
    };
    const consecutive = (existing.rate_limit?.consecutive_429s ?? 0) + 1;
    const { cooldownMs, source } = computeRateLimitCooldownMs(
      params.retry_after_ms,
      consecutive,
    );
    const rl: AccountRateLimitState = {
      limited_at_ms: nowMs,
      retry_at_ms: nowMs + cooldownMs,
      consecutive_429s: consecutive,
      retry_after_source: source,
      error_msg: params.error_msg ?? existing.rate_limit?.error_msg ?? null,
    };
    existing.rate_limit = rl;
    existing.updated_at_ms = Math.max(existing.updated_at_ms, nowMs);
    atomicWriteJson(this.quotaFilePath(accountId), existing);
    return rl;
  }

  recordHarnessQuotaExhaustion(params: {
    account_id: string;
    window_ids: string[];
    resets_at_ms?: number | null;
    fallback_hold_ms?: number;
    error_msg?: string | null;
    now_ms?: number;
  }): AccountQuotaFile {
    const nowMs = params.now_ms ?? Date.now();
    const fallbackHoldMs = params.fallback_hold_ms ?? 30 * 60_000;
    const existing = this.getAccountQuotaFile(params.account_id) ?? {
      account_id: params.account_id,
      updated_at_ms: 0,
      windows: {},
    };

    let earliestResetMs = Number.POSITIVE_INFINITY;
    for (const wid of params.window_ids) {
      const prev = existing.windows[wid];
      const resetsAtMs =
        params.resets_at_ms && params.resets_at_ms > nowMs
          ? params.resets_at_ms
          : prev?.resets_at_ms && prev.resets_at_ms > nowMs
            ? prev.resets_at_ms
            : nowMs + fallbackHoldMs;
      earliestResetMs = Math.min(earliestResetMs, resetsAtMs);
      existing.windows[wid] = {
        window_id: wid,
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
    }

    if (Number.isFinite(earliestResetMs)) {
      existing.quota_exhausted_until_ms = Math.max(
        existing.quota_exhausted_until_ms ?? 0,
        earliestResetMs,
      );
    }
    existing.updated_at_ms = Math.max(existing.updated_at_ms, nowMs);
    atomicWriteJson(this.quotaFilePath(params.account_id), existing);
    return existing;
  }

  recordAccountQuotes(
    accountId: string,
    quotes: RecordWindowQuoteInput[],
    extraUsageEnabled?: boolean | null,
  ): AccountQuotaFile {
    const existing = this.getAccountQuotaFile(accountId) ?? {
      account_id: accountId,
      updated_at_ms: 0,
      windows: {},
    };

    let maxTs = existing.updated_at_ms;
    let sawRateLimited = false;
    let sawNonRateLimited = false;
    let sawOk = false;
    let rateLimitErrorMsg: string | null = null;

    for (const q of quotes) {
      maxTs = Math.max(maxTs, q.probed_at_ms);
      const prev = existing.windows[q.window_id];
      if (q.status === "rate_limited") {
        sawRateLimited = true;
        rateLimitErrorMsg = q.error_msg ?? rateLimitErrorMsg;
        // Never overwrite an existing window state on a rate-limited probe.
        if (prev) {
          continue;
        }
      } else {
        sawNonRateLimited = true;
        if (q.status === "ok") sawOk = true;
      }

      existing.windows[q.window_id] = {
        window_id: q.window_id,
        probed_at_ms: q.probed_at_ms,
        utilization: q.status === "ok" ? q.utilization : (prev?.utilization ?? 0),
        resets_at_ms:
          q.status === "ok" ? q.resets_at_ms : (prev?.resets_at_ms ?? null),
        duration_hours_hint: q.duration_hours_hint ?? prev?.duration_hours_hint,
        raw_used: q.raw_used ?? null,
        raw_limit: q.raw_limit ?? null,
        status: q.status,
        latency_ms: q.latency_ms,
        error_msg: q.error_msg ?? null,
      };
    }

    if (sawNonRateLimited) {
      existing.rate_limit = null;
      if (sawOk) {
        existing.quota_exhausted_until_ms = null;
      }
    } else if (sawRateLimited) {
      const consecutive = (existing.rate_limit?.consecutive_429s ?? 0) + 1;
      const { cooldownMs, source } = computeRateLimitCooldownMs(null, consecutive);
      existing.rate_limit = {
        limited_at_ms: maxTs || Date.now(),
        retry_at_ms: (maxTs || Date.now()) + cooldownMs,
        consecutive_429s: consecutive,
        retry_after_source: source,
        error_msg: rateLimitErrorMsg ?? existing.rate_limit?.error_msg ?? null,
      };
    }

    existing.updated_at_ms = maxTs || Date.now();
    if (extraUsageEnabled !== undefined) {
      existing.extra_usage_enabled = extraUsageEnabled;
    }

    atomicWriteJson(this.quotaFilePath(accountId), existing);
    return existing;
  }

  recordSnapshot(input: RecordWindowQuoteInput): void {
    this.recordAccountQuotes(
      input.account_id,
      [input],
      input.extra_usage_enabled,
    );
  }

  createLease(input: CreateLeaseInput): LeaseRecord {
    const now = input.now_ms ?? Date.now();
    const leaseId = input.lease_id ?? randomUUID();
    const record: LeaseRecord = {
      lease_id: leaseId,
      parent_lease_id: input.parent_lease_id ?? null,
      account_id: input.account_id,
      cli: input.cli,
      tier: input.tier,
      model_id: input.model_id ?? null,
      pid: input.pid,
      host: input.host ?? hostname(),
      worktree_path: input.worktree_path,
      state: "ACTIVE",
      grace_remaining: input.grace_remaining,
      started_at_ms: now,
      heartbeat_at_ms: now,
      ended_at_ms: null,
      exit_code: null,
      estimated_cached_tokens: 0,
      handoff_path: null,
      handoff_claimed_by: null,
      billed_message_ids: [],
      turns: [],
    };
    atomicWriteJson(this.leaseFilePath(leaseId), record);
    return record;
  }

  getLease(leaseId: string): LeaseRecord | null {
    const lease = safeReadJson<LeaseRecord>(this.leaseFilePath(leaseId));
    if (!lease) return null;
    if (!Array.isArray(lease.billed_message_ids)) {
      lease.billed_message_ids = [];
    }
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

  updateLease(
    leaseId: string,
    mutator: (lease: LeaseRecord) => void,
  ): LeaseRecord | null {
    const lease = this.getLease(leaseId);
    if (!lease) return null;
    mutator(lease);
    this.saveLease(lease);
    return lease;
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
    const out: LeaseRecord[] = [];
    for (const entry of readdirSync(this.paths.leasesDir)) {
      if (!entry.endsWith(".json")) continue;
      const parsed = safeReadJson<LeaseRecord>(join(this.paths.leasesDir, entry));
      if (parsed) out.push(parsed);
    }
    return out;
  }

  /**
   * Computes un-reconciled optimistic burn for `(accountId, windowId)` by summing
   * turns across all leases whose `at_ms > probedAtMs`. Zero cross-process lock needed.
   */
  getOptimisticDelta(
    accountId: string,
    windowId: string,
    probedAtMs: number = 0,
  ): number {
    let sum = 0;
    for (const lease of this.listAllLeases()) {
      for (const turn of lease.turns) {
        if ((turn.account_id ?? lease.account_id) !== accountId) continue;
        if (turn.at_ms > probedAtMs && turn.window_ids.includes(windowId)) {
          sum += turn.delta_utilization;
        }
      }
    }
    return sum;
  }

  reapDeadLeases(
    nowMs: number = Date.now(),
    localHost: string = hostname(),
    livenessFn: (pid: number) => boolean = isProcessAlive,
  ): number {
    let reaped = 0;
    for (const lease of this.listAllLeases()) {
      if (lease.state !== "EXITED" && lease.host === localHost && !livenessFn(lease.pid)) {
        lease.state = "EXITED";
        lease.ended_at_ms = nowMs;
        lease.exit_code = -1;
        this.saveLease(lease);
        reaped += 1;
      } else if (
        lease.state === "EXITED" &&
        lease.ended_at_ms !== null &&
        nowMs - lease.ended_at_ms > LEASE_RETENTION_MS
      ) {
        rmSync(this.leaseFilePath(lease.lease_id), { force: true });
      }
    }
    return reaped;
  }

  getActiveLeases(accountId?: string): LeaseRecord[] {
    return this.listAllLeases()
      .filter(
        (l) =>
          l.state !== "EXITED" &&
          !l.between_accounts &&
          (accountId === undefined || l.account_id === accountId),
      )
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
    cli?: HarnessId;
  }): { accountId: string; cachedTokens: number; idleMs: number } | null {
    let best: { accountId: string; cachedTokens: number; idleMs: number } | null =
      null;
    for (const lease of this.listAllLeases()) {
      if (lease.worktree_path !== params.worktreePath) continue;
      if (params.cli && lease.cli !== params.cli) continue;
      const idleMs = Math.max(0, params.nowMs - lease.heartbeat_at_ms);
      if (idleMs > params.cacheTtlMs) continue;
      const tokens = Math.max(lease.estimated_cached_tokens, 20_000);
      if (!best || idleMs < best.idleMs) {
        best = { accountId: lease.account_id, cachedTokens: tokens, idleMs };
      }
    }
    return best;
  }

  listUnclaimedHandoffs(worktreePath?: string): LeaseRecord[] {
    return this.listAllLeases()
      .filter(
        (l) =>
          l.handoff_path !== null &&
          l.handoff_claimed_by === null &&
          existsSync(l.handoff_path) &&
          (worktreePath === undefined || l.worktree_path === worktreePath),
      )
      .sort((a, b) => (b.ended_at_ms ?? b.heartbeat_at_ms) - (a.ended_at_ms ?? a.heartbeat_at_ms));
  }

  claimLeaseHandoff(fromLeaseId: string, claimedByLeaseId: string): LeaseRecord | null {
    return this.updateLease(fromLeaseId, (lease) => {
      lease.handoff_claimed_by = claimedByLeaseId;
    });
  }
}
