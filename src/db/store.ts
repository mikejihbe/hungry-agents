import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import {
  CapabilityTier,
  HandoffRecord,
  HarnessId,
  LeaseRecord,
  LeaseState,
  ProbeSnapshot,
  ProbeStatus,
} from "../types.js";

// Silence only Node's experimental SQLite warning so hook/MCP stderr/stdout stay clean.
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
  const msg = typeof warning === "string" ? warning : warning?.message ?? "";
  if (msg.includes("SQLite is an experimental feature")) {
    return;
  }
  // @ts-expect-error forwarding variadic Node emitWarning overloads
  return origEmitWarning(warning, ...args);
}) as typeof process.emitWarning;

const sqliteMod = await import("node:sqlite");
const DatabaseSync = sqliteMod.DatabaseSync;

const SCHEMA_VERSION = 1;
const SNAPSHOT_RETENTION_MS = 14 * 24 * 3600 * 1000;
const LEASE_RETENTION_MS = 30 * 24 * 3600 * 1000;
const MAX_ROUTING_DECISIONS = 1000;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists on the system even if owned by another uid.
    return code === "EPERM";
  }
}

export interface RecordSnapshotInput {
  account_id: string;
  window_id: string;
  probed_at_ms: number;
  utilization: number;
  resets_at_ms: number | null;
  raw_used?: number | null;
  raw_limit?: number | null;
  status: ProbeStatus;
  latency_ms: number;
  error_msg?: string | null;
}

export interface CreateLeaseInput {
  lease_id?: string;
  account_id: string;
  cli: HarnessId;
  tier: CapabilityTier;
  model_id?: string | null;
  pid: number;
  host?: string;
  worktree_path: string;
  orca_handle?: string | null;
  grace_remaining: number;
  now_ms?: number;
}

export class StateStore {
  readonly db: DatabaseSyncType;

  constructor(readonly dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.init();
  }

  private init(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS probe_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        window_id TEXT NOT NULL,
        probed_at_ms INTEGER NOT NULL,
        utilization REAL NOT NULL,
        resets_at_ms INTEGER,
        raw_used REAL,
        raw_limit REAL,
        status TEXT NOT NULL,
        latency_ms INTEGER NOT NULL,
        error_msg TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_acct_win_time
        ON probe_snapshots (account_id, window_id, probed_at_ms DESC);

      CREATE TABLE IF NOT EXISTS optimistic_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lease_id TEXT,
        account_id TEXT NOT NULL,
        window_id TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL,
        tier TEXT NOT NULL,
        model_id TEXT,
        est_input_tokens INTEGER NOT NULL DEFAULT 0,
        est_output_tokens INTEGER NOT NULL DEFAULT 0,
        delta_utilization REAL NOT NULL,
        reconciled INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_unreconciled
        ON optimistic_ledger (account_id, window_id, reconciled);

      CREATE TABLE IF NOT EXISTS leases (
        lease_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        cli TEXT NOT NULL,
        tier TEXT NOT NULL,
        model_id TEXT,
        pid INTEGER NOT NULL,
        host TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        orca_handle TEXT,
        state TEXT NOT NULL,
        grace_remaining INTEGER NOT NULL,
        started_at_ms INTEGER NOT NULL,
        heartbeat_at_ms INTEGER NOT NULL,
        ended_at_ms INTEGER,
        exit_code INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_leases_active
        ON leases (account_id, state);
      CREATE INDEX IF NOT EXISTS idx_leases_worktree
        ON leases (worktree_path, started_at_ms DESC);

      CREATE TABLE IF NOT EXISTS handoffs (
        handoff_id TEXT PRIMARY KEY,
        from_lease_id TEXT NOT NULL,
        claimed_by_lease_id TEXT,
        worktree_path TEXT NOT NULL,
        git_head_sha TEXT,
        handoff_path TEXT NOT NULL,
        tier TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        claimed_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_handoffs_unclaimed
        ON handoffs (worktree_path, claimed_by_lease_id, created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS routing_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        decided_at_ms INTEGER NOT NULL,
        surface TEXT NOT NULL,
        req_cli TEXT,
        req_tier TEXT NOT NULL,
        chosen_account_id TEXT,
        candidates_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runtime_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);

    this.setMeta("schema_version", SCHEMA_VERSION);
  }

  close(): void {
    this.db.close();
  }

  setMeta(key: string, value: unknown, nowMs: number = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO runtime_meta (key, value_json, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(key, JSON.stringify(value), nowMs);
  }

  getMeta<T = unknown>(key: string): { value: T; updated_at_ms: number } | null {
    const row = this.db
      .prepare(`SELECT value_json, updated_at_ms FROM runtime_meta WHERE key = ?`)
      .get(key) as { value_json: string; updated_at_ms: number } | undefined;
    if (!row) return null;
    return {
      value: JSON.parse(row.value_json) as T,
      updated_at_ms: row.updated_at_ms,
    };
  }

  recordSnapshot(input: RecordSnapshotInput): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = this.db
        .prepare(
          `INSERT INTO probe_snapshots
            (account_id, window_id, probed_at_ms, utilization, resets_at_ms, raw_used, raw_limit, status, latency_ms, error_msg)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.account_id,
          input.window_id,
          input.probed_at_ms,
          input.utilization,
          input.resets_at_ms,
          input.raw_used ?? null,
          input.raw_limit ?? null,
          input.status,
          input.latency_ms,
          input.error_msg ?? null,
        );

      if (input.status === "ok") {
        // Reconcile optimistic turns recorded at or before this authoritative probe timestamp.
        this.db
          .prepare(
            `UPDATE optimistic_ledger
             SET reconciled = 1
             WHERE account_id = ? AND window_id = ? AND reconciled = 0 AND recorded_at_ms <= ?`,
          )
          .run(input.account_id, input.window_id, input.probed_at_ms);
      }

      this.db.exec("COMMIT");
      return Number(res.lastInsertRowid);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getLatestSnapshot(accountId: string, windowId: string): ProbeSnapshot | null {
    const row = this.db
      .prepare(
        `SELECT * FROM probe_snapshots
         WHERE account_id = ? AND window_id = ?
         ORDER BY probed_at_ms DESC, id DESC
         LIMIT 1`,
      )
      .get(accountId, windowId) as ProbeSnapshot | undefined;
    return row ?? null;
  }

  getLatestOkSnapshot(accountId: string, windowId: string): ProbeSnapshot | null {
    const row = this.db
      .prepare(
        `SELECT * FROM probe_snapshots
         WHERE account_id = ? AND window_id = ? AND status = 'ok'
         ORDER BY probed_at_ms DESC, id DESC
         LIMIT 1`,
      )
      .get(accountId, windowId) as ProbeSnapshot | undefined;
    return row ?? null;
  }

  recordOptimisticTurn(params: {
    lease_id: string | null;
    account_id: string;
    window_ids: string[];
    tier: CapabilityTier;
    model_id?: string | null;
    delta_utilization: number;
    est_input_tokens?: number;
    est_output_tokens?: number;
    now_ms?: number;
  }): void {
    const now = params.now_ms ?? Date.now();
    if (params.delta_utilization <= 0 || params.window_ids.length === 0) {
      return;
    }
    const stmt = this.db.prepare(
      `INSERT INTO optimistic_ledger
        (lease_id, account_id, window_id, recorded_at_ms, tier, model_id, est_input_tokens, est_output_tokens, delta_utilization, reconciled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const wid of params.window_ids) {
        stmt.run(
          params.lease_id,
          params.account_id,
          wid,
          now,
          params.tier,
          params.model_id ?? null,
          params.est_input_tokens ?? 0,
          params.est_output_tokens ?? 0,
          params.delta_utilization,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getOptimisticDelta(accountId: string, windowId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(delta_utilization), 0.0) AS total
         FROM optimistic_ledger
         WHERE account_id = ? AND window_id = ? AND reconciled = 0`,
      )
      .get(accountId, windowId) as { total: number };
    return row.total ?? 0;
  }

  createLease(input: CreateLeaseInput): LeaseRecord {
    const now = input.now_ms ?? Date.now();
    const record: LeaseRecord = {
      lease_id: input.lease_id ?? randomUUID(),
      account_id: input.account_id,
      cli: input.cli,
      tier: input.tier,
      model_id: input.model_id ?? null,
      pid: input.pid,
      host: input.host ?? hostname(),
      worktree_path: input.worktree_path,
      orca_handle: input.orca_handle ?? null,
      state: "ACTIVE",
      grace_remaining: input.grace_remaining,
      started_at_ms: now,
      heartbeat_at_ms: now,
      ended_at_ms: null,
      exit_code: null,
    };
    this.db
      .prepare(
        `INSERT INTO leases
          (lease_id, account_id, cli, tier, model_id, pid, host, worktree_path, orca_handle, state, grace_remaining, started_at_ms, heartbeat_at_ms, ended_at_ms, exit_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        record.lease_id,
        record.account_id,
        record.cli,
        record.tier,
        record.model_id,
        record.pid,
        record.host,
        record.worktree_path,
        record.orca_handle,
        record.state,
        record.grace_remaining,
        record.started_at_ms,
        record.heartbeat_at_ms,
      );
    return record;
  }

  getLease(leaseId: string): LeaseRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM leases WHERE lease_id = ?`)
      .get(leaseId) as LeaseRecord | undefined;
    return row ?? null;
  }

  updateLeaseState(
    leaseId: string,
    state: LeaseState,
    opts: { grace_remaining?: number; exit_code?: number | null; now_ms?: number } = {},
  ): void {
    const now = opts.now_ms ?? Date.now();
    const endedAt = state === "EXITED" ? now : null;
    if (opts.grace_remaining !== undefined) {
      this.db
        .prepare(
          `UPDATE leases
           SET state = ?, grace_remaining = ?, heartbeat_at_ms = ?, ended_at_ms = COALESCE(?, ended_at_ms), exit_code = COALESCE(?, exit_code)
           WHERE lease_id = ?`,
        )
        .run(
          state,
          opts.grace_remaining,
          now,
          endedAt,
          opts.exit_code ?? null,
          leaseId,
        );
    } else {
      this.db
        .prepare(
          `UPDATE leases
           SET state = ?, heartbeat_at_ms = ?, ended_at_ms = COALESCE(?, ended_at_ms), exit_code = COALESCE(?, exit_code)
           WHERE lease_id = ?`,
        )
        .run(state, now, endedAt, opts.exit_code ?? null, leaseId);
    }
  }

  reapDeadLeases(
    nowMs: number = Date.now(),
    localHost: string = hostname(),
    livenessFn: (pid: number) => boolean = isProcessAlive,
  ): number {
    const openRows = this.db
      .prepare(
        `SELECT lease_id, pid, host FROM leases WHERE state != 'EXITED'`,
      )
      .all() as Array<{ lease_id: string; pid: number; host: string }>;

    let reaped = 0;
    const stmt = this.db.prepare(
      `UPDATE leases SET state = 'EXITED', ended_at_ms = ?, exit_code = -1 WHERE lease_id = ?`,
    );
    for (const row of openRows) {
      if (row.host === localHost && !livenessFn(row.pid)) {
        stmt.run(nowMs, row.lease_id);
        reaped += 1;
      }
    }
    return reaped;
  }

  getActiveLeases(accountId?: string): LeaseRecord[] {
    if (accountId) {
      return this.db
        .prepare(
          `SELECT * FROM leases WHERE account_id = ? AND state != 'EXITED' ORDER BY started_at_ms DESC`,
        )
        .all(accountId) as unknown as LeaseRecord[];
    }
    return this.db
      .prepare(
        `SELECT * FROM leases WHERE state != 'EXITED' ORDER BY started_at_ms DESC`,
      )
      .all() as unknown as LeaseRecord[];
  }

  getLastAccountForWorktree(
    worktreePath: string,
    cli?: HarnessId,
  ): string | null {
    const row = cli
      ? (this.db
          .prepare(
            `SELECT account_id FROM leases
             WHERE worktree_path = ? AND cli = ?
             ORDER BY heartbeat_at_ms DESC
             LIMIT 1`,
          )
          .get(worktreePath, cli) as { account_id: string } | undefined)
      : (this.db
          .prepare(
            `SELECT account_id FROM leases
             WHERE worktree_path = ?
             ORDER BY heartbeat_at_ms DESC
             LIMIT 1`,
          )
          .get(worktreePath) as { account_id: string } | undefined);
    return row?.account_id ?? null;
  }

  registerHandoff(params: {
    from_lease_id: string;
    worktree_path: string;
    git_head_sha?: string | null;
    handoff_path: string;
    tier: CapabilityTier;
    now_ms?: number;
  }): HandoffRecord {
    const now = params.now_ms ?? Date.now();
    const rec: HandoffRecord = {
      handoff_id: randomUUID(),
      from_lease_id: params.from_lease_id,
      claimed_by_lease_id: null,
      worktree_path: params.worktree_path,
      git_head_sha: params.git_head_sha ?? null,
      handoff_path: params.handoff_path,
      tier: params.tier,
      created_at_ms: now,
      claimed_at_ms: null,
    };
    this.db
      .prepare(
        `INSERT INTO handoffs
          (handoff_id, from_lease_id, claimed_by_lease_id, worktree_path, git_head_sha, handoff_path, tier, created_at_ms, claimed_at_ms)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        rec.handoff_id,
        rec.from_lease_id,
        rec.worktree_path,
        rec.git_head_sha,
        rec.handoff_path,
        rec.tier,
        rec.created_at_ms,
      );
    return rec;
  }

  getPendingHandoff(worktreePath: string): HandoffRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM handoffs
         WHERE worktree_path = ? AND claimed_by_lease_id IS NULL
         ORDER BY created_at_ms DESC
         LIMIT 1`,
      )
      .get(worktreePath) as HandoffRecord | undefined;
    return row ?? null;
  }

  claimHandoff(
    handoffId: string,
    claimedByLeaseId: string,
    nowMs: number = Date.now(),
  ): void {
    this.db
      .prepare(
        `UPDATE handoffs
         SET claimed_by_lease_id = ?, claimed_at_ms = ?
         WHERE handoff_id = ?`,
      )
      .run(claimedByLeaseId, nowMs, handoffId);
  }

  recordRoutingDecision(params: {
    decided_at_ms: number;
    surface: "shim" | "dispatch" | "mcp" | "explain";
    req_cli?: HarnessId;
    req_tier: CapabilityTier;
    chosen_account_id: string | null;
    candidates: unknown;
  }): void {
    this.db
      .prepare(
        `INSERT INTO routing_decisions
          (decided_at_ms, surface, req_cli, req_tier, chosen_account_id, candidates_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.decided_at_ms,
        params.surface,
        params.req_cli ?? null,
        params.req_tier,
        params.chosen_account_id,
        JSON.stringify(params.candidates),
      );

    // Keep ring buffer bounded to MAX_ROUTING_DECISIONS.
    this.db
      .prepare(
        `DELETE FROM routing_decisions
         WHERE id NOT IN (
           SELECT id FROM routing_decisions ORDER BY id DESC LIMIT ?
         )`,
      )
      .run(MAX_ROUTING_DECISIONS);
  }

  getLastRoutingDecision(): {
    id: number;
    decided_at_ms: number;
    surface: string;
    req_cli: string | null;
    req_tier: string;
    chosen_account_id: string | null;
    candidates: unknown;
  } | null {
    const row = this.db
      .prepare(`SELECT * FROM routing_decisions ORDER BY id DESC LIMIT 1`)
      .get() as
      | {
          id: number;
          decided_at_ms: number;
          surface: string;
          req_cli: string | null;
          req_tier: string;
          chosen_account_id: string | null;
          candidates_json: string;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      decided_at_ms: row.decided_at_ms,
      surface: row.surface,
      req_cli: row.req_cli,
      req_tier: row.req_tier,
      chosen_account_id: row.chosen_account_id,
      candidates: JSON.parse(row.candidates_json),
    };
  }

  pruneHistoricalRows(nowMs: number = Date.now()): void {
    this.db
      .prepare(`DELETE FROM probe_snapshots WHERE probed_at_ms < ?`)
      .run(nowMs - SNAPSHOT_RETENTION_MS);
    this.db
      .prepare(
        `DELETE FROM leases WHERE state = 'EXITED' AND ended_at_ms IS NOT NULL AND ended_at_ms < ?`,
      )
      .run(nowMs - LEASE_RETENTION_MS);
    this.db
      .prepare(
        `DELETE FROM optimistic_ledger WHERE reconciled = 1 AND recorded_at_ms < ?`,
      )
      .run(nowMs - SNAPSHOT_RETENTION_MS);
  }
}
