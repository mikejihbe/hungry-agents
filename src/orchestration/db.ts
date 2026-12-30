import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from "node:sqlite";
import { pause } from "../files.js";
import type { HungryPaths } from "../paths.js";
import type {
    AckType,
    DeliverMode,
    MessageKind,
    MessageRow,
    SpawnRow,
} from "./types.js";

const SCHEMA_VERSION = 1;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
/** Matches messages `m` to a lease that no hook has shown it yet. */
const UNREAD = `m.to_lease_id = ? AND NOT EXISTS (
  SELECT 1 FROM acks a WHERE a.message_id = m.id AND a.ack_type = 'hook_presented'
)`;
/** Messages that should not wait for the parent's next turn. */
const WAKE_KINDS = ["result", "question"];

/** Shared orchestration store for all workstreams (`root_lease_id` on every row). */
export function agentsDbPath(paths: HungryPaths): string {
  return join(paths.orchestrationDir, "agents.sqlite");
}

export function tailLogPath(
  paths: HungryPaths,
  rootLeaseId: string,
  childLeaseId: string,
): string {
  return join(
    paths.orchestrationDir,
    rootLeaseId,
    "tails",
    `${childLeaseId}.log`,
  );
}

export class AgentsStore {
  private db: DatabaseSyncType;

  constructor(dbPath: string) {
    mkdirSync(join(dbPath, ".."), { recursive: true });
    // Loaded only here, so that other commands do not print Node's SQLite warning.
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    this.db = new DatabaseSync(dbPath);
    // First, so that the pragmas below also wait for a lock instead of failing.
    this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
    this.useWal();
    this.db.exec(`PRAGMA synchronous = NORMAL;`);
    this.migrate();
  }

  /** The first to open a database turns WAL on, and SQLite refuses at once, rather than wait, if another is writing. */
  private useWal(): void {
    for (const deadline = Date.now() + DEFAULT_BUSY_TIMEOUT_MS; ; pause()) {
      try {
        this.db.exec(`PRAGMA journal_mode = WAL;`);
        return;
      } catch (err) {
        if (Date.now() > deadline || !String(err).includes("database is locked")) throw err;
      }
    }
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);`);
    const current = this.get<{ version: number }>(`SELECT version FROM schema_version LIMIT 1`);
    if (current) {
      if (current.version === SCHEMA_VERSION) return;
      throw new Error(`Unsupported agents DB schema version ${current.version} (expected ${SCHEMA_VERSION})`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        root_lease_id TEXT NOT NULL,
        from_lease_id TEXT NOT NULL,
        to_lease_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        deliver TEXT NOT NULL,
        body TEXT NOT NULL,
        metadata_json TEXT,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_inbox
        ON messages (to_lease_id, created_at_ms);
      CREATE INDEX IF NOT EXISTS idx_messages_root
        ON messages (root_lease_id, created_at_ms);

      CREATE TABLE IF NOT EXISTS acks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL,
        ack_type TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        detail TEXT,
        FOREIGN KEY (message_id) REFERENCES messages(id)
      );
      CREATE INDEX IF NOT EXISTS idx_acks_message ON acks (message_id, ack_type);

      CREATE TABLE IF NOT EXISTS spawns (
        spawn_id TEXT PRIMARY KEY,
        root_lease_id TEXT NOT NULL,
        parent_lease_id TEXT NOT NULL,
        child_lease_id TEXT NOT NULL UNIQUE,
        spawn_seq INTEGER NOT NULL,
        terminal_backend TEXT NOT NULL,
        backend_handle_json TEXT,
        activity_state TEXT,
        activity_at_ms INTEGER,
        tail_log_path TEXT,
        created_at_ms INTEGER NOT NULL,
        ended_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_spawns_root ON spawns (root_lease_id);
    `);
    this.run(`INSERT INTO schema_version (version) VALUES (?)`, SCHEMA_VERSION);
  }

  private get<Row>(sql: string, ...params: SQLInputValue[]): Row | null {
    return (this.db.prepare(sql).get(...params) as Row | undefined) ?? null;
  }

  private all<Row>(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  /** Runs a write and returns how many rows it changed. */
  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }

  insertMessage(input: {
    root_lease_id: string;
    from_lease_id: string;
    to_lease_id: string;
    kind: MessageKind;
    deliver: DeliverMode;
    body: string;
    metadata?: Record<string, unknown> | undefined;
    created_at_ms?: number;
  }): MessageRow {
    const { metadata, ...fields } = input;
    const row: MessageRow = {
      id: randomUUID(),
      created_at_ms: Date.now(),
      ...fields,
      metadata_json: metadata ? JSON.stringify(metadata) : null,
    };
    this.db
      .prepare(
        `INSERT INTO messages (
          id, root_lease_id, from_lease_id, to_lease_id, kind, deliver, body, metadata_json, created_at_ms
        ) VALUES (
          :id, :root_lease_id, :from_lease_id, :to_lease_id, :kind, :deliver, :body, :metadata_json, :created_at_ms
        )`,
      )
      .run({ ...row });
    return row;
  }

  insertAck(messageId: string, ackType: AckType, detail: string | null = null): void {
    this.run(
      `INSERT INTO acks (message_id, ack_type, at_ms, detail) VALUES (?, ?, ?, ?)`,
      messageId,
      ackType,
      Date.now(),
      detail,
    );
  }

  countUnread(toLeaseId: string): number {
    return this.get<{ c: number }>(`SELECT COUNT(*) AS c FROM messages m WHERE ${UNREAD}`, toLeaseId)!.c;
  }

  /** The next batch of unread mail, in the order it was sent. What wakes a parent goes ahead of older notes. */
  listPendingForHook(toLeaseId: string, limit = 20): MessageRow[] {
    const wakes = `m.kind IN (${WAKE_KINDS.map((kind) => `'${kind}'`).join()})`;
    return this.all(
      `SELECT * FROM (SELECT m.* FROM messages m WHERE ${UNREAD} ORDER BY ${wakes} DESC, m.created_at_ms LIMIT ?)
       ORDER BY created_at_ms`,
      toLeaseId,
      limit,
    );
  }

  /** Marks the next batch as read and returns it, to one reader only. `toWake` leaves it when nothing there wakes a parent. */
  takeUnread(toLeaseId: string, toWake = false): MessageRow[] {
    // Most looks find nothing, and need not wait for whoever is writing.
    if (this.countUnread(toLeaseId) === 0) return [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const unread = this.listPendingForHook(toLeaseId);
      const taken = toWake && !unread.some((m) => WAKE_KINDS.includes(m.kind)) ? [] : unread;
      this.markHookPresented(taken.map((m) => m.id));
      this.db.exec("COMMIT");
      return taken;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite has already rolled back, as it does when the disk is full.
      }
      throw err;
    }
  }

  markHookPresented(messageIds: string[]): void {
    for (const id of messageIds) this.insertAck(id, "hook_presented");
  }

  lastMessageAtMs(leaseId: string, direction: "from" | "to"): number | null {
    const sql = `SELECT MAX(created_at_ms) AS mx FROM messages WHERE ${direction}_lease_id = ?`;
    return this.get<{ mx: number | null }>(sql, leaseId)!.mx;
  }

  getLatestResultForChild(childLeaseId: string): MessageRow | null {
    return this.get(
      `SELECT * FROM messages WHERE from_lease_id = ? AND kind = 'result' ORDER BY created_at_ms DESC LIMIT 1`,
      childLeaseId,
    );
  }

  hasResultForChild(childLeaseId: string): boolean {
    return this.getLatestResultForChild(childLeaseId) !== null;
  }

  /** A result stands until the parent sends the child something newer. */
  hasCurrentResult(childLeaseId: string): boolean {
    const result = this.getLatestResultForChild(childLeaseId);
    if (!result) return false;
    const newer = this.get(
      `SELECT 1 FROM messages m JOIN spawns s
         ON s.child_lease_id = m.to_lease_id AND s.parent_lease_id = m.from_lease_id
       WHERE m.to_lease_id = ? AND m.created_at_ms > ? LIMIT 1`,
      childLeaseId,
      result.created_at_ms,
    );
    return newer === null;
  }

  listRecentMessagesFromChild(childLeaseId: string, limit: number): MessageRow[] {
    return this.all(
      `SELECT * FROM messages WHERE from_lease_id = ? ORDER BY created_at_ms DESC LIMIT ?`,
      childLeaseId,
      limit,
    );
  }

  upsertSpawn(
    input: Pick<
      SpawnRow,
      "spawn_id" | "root_lease_id" | "parent_lease_id" | "child_lease_id" | "spawn_seq" | "terminal_backend"
    > &
      Partial<Pick<SpawnRow, "backend_handle_json" | "tail_log_path" | "created_at_ms">>,
  ): void {
    this.db
      .prepare(
        `INSERT INTO spawns (
          spawn_id, root_lease_id, parent_lease_id, child_lease_id, spawn_seq,
          terminal_backend, backend_handle_json, tail_log_path, created_at_ms
        ) VALUES (
          :spawn_id, :root_lease_id, :parent_lease_id, :child_lease_id, :spawn_seq,
          :terminal_backend, :backend_handle_json, :tail_log_path, :created_at_ms
        )
        ON CONFLICT(child_lease_id) DO UPDATE SET
          root_lease_id = excluded.root_lease_id,
          parent_lease_id = excluded.parent_lease_id,
          terminal_backend = excluded.terminal_backend,
          backend_handle_json = excluded.backend_handle_json,
          tail_log_path = COALESCE(excluded.tail_log_path, spawns.tail_log_path),
          ended_at_ms = NULL`,
      )
      .run({ backend_handle_json: null, tail_log_path: null, created_at_ms: Date.now(), ...input });
  }

  getSpawnByChild(childLeaseId: string): SpawnRow | null {
    return this.get(`SELECT * FROM spawns WHERE child_lease_id = ?`, childLeaseId);
  }

  listSpawnsForRoot(rootLeaseId: string): SpawnRow[] {
    return this.all(`SELECT * FROM spawns WHERE root_lease_id = ? ORDER BY created_at_ms ASC`, rootLeaseId);
  }

  /** By parent, not root: a session resumed inside another gets a new root, and its children's rows keep the old one. */
  listSpawnsForParent(parentLeaseId: string): SpawnRow[] {
    return this.all(`SELECT * FROM spawns WHERE parent_lease_id = ?`, parentLeaseId);
  }

  endSpawn(childLeaseId: string, endedAtMs: number): void {
    this.run(`UPDATE spawns SET ended_at_ms = ? WHERE child_lease_id = ?`, endedAtMs, childLeaseId);
  }

  nextSpawnSeq(rootLeaseId: string): number {
    const sql = `SELECT COALESCE(MAX(spawn_seq), 0) + 1 AS n FROM spawns WHERE root_lease_id = ?`;
    return this.get<{ n: number }>(sql, rootLeaseId)!.n;
  }

  listRootLeaseIds(): string[] {
    return this.all<{ id: string }>(
      `SELECT root_lease_id AS id FROM messages UNION SELECT root_lease_id FROM spawns ORDER BY id`,
    ).map((row) => row.id);
  }

  /** Deletes messages older than the cutoff, in one workstream or all of them. */
  vacuumOlderThan(cutoffMs: number, rootLeaseId?: string): { messages: number; acks: number } {
    const where = `created_at_ms < ?${rootLeaseId ? " AND root_lease_id = ?" : ""}`;
    const params = rootLeaseId ? [cutoffMs, rootLeaseId] : [cutoffMs];
    return {
      acks: this.run(`DELETE FROM acks WHERE message_id IN (SELECT id FROM messages WHERE ${where})`, ...params),
      messages: this.run(`DELETE FROM messages WHERE ${where}`, ...params),
    };
  }

  compactStore(): void {
    this.db.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
    this.db.exec(`VACUUM;`);
  }
}

export function openAgentsStore(paths: HungryPaths): AgentsStore {
  return new AgentsStore(agentsDbPath(paths));
}

export function withAgentsStore<T>(paths: HungryPaths, use: (agents: AgentsStore) => T): T {
  const agents = openAgentsStore(paths);
  try {
    return use(agents);
  } finally {
    agents.close();
  }
}
