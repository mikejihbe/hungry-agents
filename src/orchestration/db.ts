import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HungryPaths } from "../paths.js";
import {
  AckType,
  DeliverMode,
  MessageKind,
  MessageRow,
  SpawnRow,
} from "./types.js";
import { DEFAULT_TERMINAL_BACKEND_ID } from "./terminal-backends/registry.js";

const SCHEMA_VERSION = 3;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;

/** Single shared orchestration mailbox for all root leases (indexed by `root_lease_id`). */
export function mailboxDbPath(paths: HungryPaths): string {
  return join(paths.orchestrationDir, "mailbox.sqlite");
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

export class MailboxStore {
  private db: DatabaseSync;
  private paths: HungryPaths | null;

  constructor(dbPath: string, paths: HungryPaths | null = null) {
    mkdirSync(join(dbPath, ".."), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.paths = paths;
    this.db.exec(`PRAGMA journal_mode = WAL;`);
    this.db.exec(`PRAGMA synchronous = NORMAL;`);
    this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER NOT NULL
      );
    `);
    const row = this.db
      .prepare(`SELECT version FROM schema_version LIMIT 1`)
      .get() as { version: number } | undefined;
    if (!row) {
      this.applySchemaV2();
      if (this.paths) {
        this.importLegacyPerRootMailboxes(this.paths);
      }
      this.db.prepare(`INSERT INTO schema_version (version) VALUES (?)`).run(
        SCHEMA_VERSION,
      );
      return;
    }
    if (row.version === 1) {
      this.migrateV1ToV2();
      this.migrateV2ToV3();
      this.db.prepare(`UPDATE schema_version SET version = ?`).run(
        SCHEMA_VERSION,
      );
      return;
    }
    if (row.version === 2) {
      this.migrateV2ToV3();
      this.db.prepare(`UPDATE schema_version SET version = ?`).run(
        SCHEMA_VERSION,
      );
      return;
    }
    if (row.version !== SCHEMA_VERSION) {
      throw new Error(
        `Unsupported mailbox schema version ${row.version} (expected ${SCHEMA_VERSION})`,
      );
    }
  }

  private migrateV2ToV3(): void {
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_messages_root ON messages (root_lease_id, created_at_ms);`,
    );
    if (this.paths) {
      this.importLegacyPerRootMailboxes(this.paths);
    }
  }

  /**
   * One-time import from pre-v3 layout: `{orchestration}/{root}/mailbox.sqlite`.
   */
  private importLegacyPerRootMailboxes(paths: HungryPaths): void {
    const globalPath = mailboxDbPath(paths);
    const dir = paths.orchestrationDir;
    if (!existsSync(dir)) return;

    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const legacyPath = join(dir, ent.name, "mailbox.sqlite");
      if (legacyPath === globalPath || !existsSync(legacyPath)) continue;

      const alias = `legacy_${ent.name.replace(/[^a-zA-Z0-9_]/g, "_")}`;
      try {
        const escaped = legacyPath.replace(/'/g, "''");
        this.db.exec(`ATTACH DATABASE '${escaped}' AS ${alias}`);
        this.db.exec(
          `INSERT OR IGNORE INTO messages SELECT * FROM ${alias}.messages`,
        );
        this.db.exec(
          `INSERT OR IGNORE INTO acks SELECT * FROM ${alias}.acks`,
        );
        this.db.exec(
          `INSERT OR IGNORE INTO spawns SELECT * FROM ${alias}.spawns`,
        );
        this.db.exec(`DETACH DATABASE ${alias}`);
      } catch {
        try {
          this.db.exec(`DETACH DATABASE ${alias}`);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private applySchemaV2(): void {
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
      CREATE INDEX IF NOT EXISTS idx_messages_root ON messages (root_lease_id, created_at_ms);
    `);
  }

  private migrateV1ToV2(): void {
    const hasLegacy = this.db
      .prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name='spawns' AND sql LIKE '%rex_session_id%'`,
      )
      .get();
    if (!hasLegacy) {
      this.applySchemaV2();
      return;
    }

    this.db.exec(`
      CREATE TABLE spawns_v2 (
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
    `);

    const legacy = this.db
      .prepare(`SELECT * FROM spawns`)
      .all() as Array<Record<string, unknown>>;

    const insert = this.db.prepare(`
      INSERT INTO spawns_v2 (
        spawn_id, root_lease_id, parent_lease_id, child_lease_id, spawn_seq,
        terminal_backend, backend_handle_json, activity_state, activity_at_ms,
        tail_log_path, created_at_ms, ended_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const row of legacy) {
      const backend = String(row.backend ?? DEFAULT_TERMINAL_BACKEND_ID);
      const terminalBackend =
        backend === "external" ? DEFAULT_TERMINAL_BACKEND_ID : backend;
      const handle: Record<string, unknown> = {};
      if (row.rex_session_id) handle.rex_session_id = row.rex_session_id;
      if (row.rex_block_id) handle.rex_block_id = row.rex_block_id;
      const handleJson =
        Object.keys(handle).length > 0 ? JSON.stringify(handle) : null;
      const params: Array<string | number | null> = [
        String(row.spawn_id),
        String(row.root_lease_id),
        String(row.parent_lease_id),
        String(row.child_lease_id),
        Number(row.spawn_seq),
        terminalBackend,
        handleJson,
        row.rex_psp_state != null ? String(row.rex_psp_state) : null,
        row.rex_psp_at_ms != null ? Number(row.rex_psp_at_ms) : null,
        row.tail_log_path != null ? String(row.tail_log_path) : null,
        Number(row.created_at_ms),
        row.ended_at_ms != null ? Number(row.ended_at_ms) : null,
      ];
      insert.run(...params);
    }

    this.db.exec(`DROP TABLE spawns; ALTER TABLE spawns_v2 RENAME TO spawns;`);
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_spawns_root ON spawns (root_lease_id);`,
    );
  }

  insertMessage(input: {
    root_lease_id: string;
    from_lease_id: string;
    to_lease_id: string;
    kind: MessageKind;
    deliver: DeliverMode;
    body: string;
    metadata?: Record<string, unknown>;
    id?: string;
    created_at_ms?: number;
  }): MessageRow {
    const id = input.id ?? randomUUID();
    const created_at_ms = input.created_at_ms ?? Date.now();
    const metadata_json = input.metadata
      ? JSON.stringify(input.metadata)
      : null;
    this.db
      .prepare(
        `INSERT INTO messages (
          id, root_lease_id, from_lease_id, to_lease_id,
          kind, deliver, body, metadata_json, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.root_lease_id,
        input.from_lease_id,
        input.to_lease_id,
        input.kind,
        input.deliver,
        input.body,
        metadata_json,
        created_at_ms,
      );
    return {
      id,
      root_lease_id: input.root_lease_id,
      from_lease_id: input.from_lease_id,
      to_lease_id: input.to_lease_id,
      kind: input.kind,
      deliver: input.deliver,
      body: input.body,
      metadata_json,
      created_at_ms,
    };
  }

  insertAck(input: {
    message_id: string;
    ack_type: AckType;
    at_ms?: number;
    detail?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO acks (message_id, ack_type, at_ms, detail) VALUES (?, ?, ?, ?)`,
      )
      .run(
        input.message_id,
        input.ack_type,
        input.at_ms ?? Date.now(),
        input.detail ?? null,
      );
  }

  countUnread(toLeaseId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM messages m
         WHERE m.to_lease_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM acks a
             WHERE a.message_id = m.id AND a.ack_type = 'hook_presented'
           )`,
      )
      .get(toLeaseId) as { c: number };
    return row.c;
  }

  lastMessageAtMs(leaseId: string, direction: "from" | "to"): number | null {
    const col = direction === "from" ? "from_lease_id" : "to_lease_id";
    const row = this.db
      .prepare(
        `SELECT MAX(created_at_ms) AS mx FROM messages WHERE ${col} = ?`,
      )
      .get(leaseId) as { mx: number | null };
    return row.mx ?? null;
  }

  hasResultForChild(childLeaseId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM messages
         WHERE from_lease_id = ? AND kind = 'result' LIMIT 1`,
      )
      .get(childLeaseId) as { 1: number } | undefined;
    return row !== undefined;
  }

  listPendingForHook(toLeaseId: string, limit = 20): MessageRow[] {
    return this.db
      .prepare(
        `SELECT m.* FROM messages m
         WHERE m.to_lease_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM acks a
             WHERE a.message_id = m.id AND a.ack_type = 'hook_presented'
           )
         ORDER BY m.created_at_ms ASC
         LIMIT ?`,
      )
      .all(toLeaseId, limit) as unknown as MessageRow[];
  }

  markHookPresented(messageIds: string[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO acks (message_id, ack_type, at_ms, detail) VALUES (?, 'hook_presented', ?, NULL)`,
    );
    const now = Date.now();
    for (const id of messageIds) {
      stmt.run(id, now);
    }
  }

  upsertSpawn(input: {
    spawn_id: string;
    root_lease_id: string;
    parent_lease_id: string;
    child_lease_id: string;
    spawn_seq: number;
    terminal_backend: string;
    backend_handle_json?: string | null;
    tail_log_path?: string | null;
    created_at_ms?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO spawns (
          spawn_id, root_lease_id, parent_lease_id, child_lease_id,
          spawn_seq, terminal_backend, backend_handle_json,
          tail_log_path, created_at_ms, ended_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(child_lease_id) DO UPDATE SET
          terminal_backend = excluded.terminal_backend,
          backend_handle_json = COALESCE(excluded.backend_handle_json, spawns.backend_handle_json),
          tail_log_path = COALESCE(excluded.tail_log_path, spawns.tail_log_path)`,
      )
      .run(
        input.spawn_id,
        input.root_lease_id,
        input.parent_lease_id,
        input.child_lease_id,
        input.spawn_seq,
        input.terminal_backend,
        input.backend_handle_json ?? null,
        input.tail_log_path ?? null,
        input.created_at_ms ?? Date.now(),
      );
  }

  getSpawnByChild(childLeaseId: string): SpawnRow | null {
    const row = this.db
      .prepare(`SELECT * FROM spawns WHERE child_lease_id = ?`)
      .get(childLeaseId) as unknown as SpawnRow | undefined;
    return row ?? null;
  }

  listSpawnsForRoot(rootLeaseId: string): SpawnRow[] {
    return this.db
      .prepare(
        `SELECT * FROM spawns WHERE root_lease_id = ? ORDER BY created_at_ms ASC`,
      )
      .all(rootLeaseId) as unknown as SpawnRow[];
  }

  updateSpawnActivity(
    childLeaseId: string,
    state: string | null,
    atMs: number,
  ): void {
    this.db
      .prepare(
        `UPDATE spawns SET activity_state = ?, activity_at_ms = ? WHERE child_lease_id = ?`,
      )
      .run(state, atMs, childLeaseId);
  }

  endSpawn(childLeaseId: string, endedAtMs: number): void {
    this.db
      .prepare(`UPDATE spawns SET ended_at_ms = ? WHERE child_lease_id = ?`)
      .run(endedAtMs, childLeaseId);
  }

  nextSpawnSeq(rootLeaseId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(spawn_seq), 0) + 1 AS n FROM spawns WHERE root_lease_id = ?`,
      )
      .get(rootLeaseId) as { n: number };
    return row.n;
  }

  listRootLeaseIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT root_lease_id AS id FROM (
          SELECT root_lease_id FROM messages
          UNION
          SELECT root_lease_id FROM spawns
        ) ORDER BY root_lease_id`,
      )
      .all() as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  vacuumOlderThan(
    cutoffMs: number,
    rootLeaseId?: string,
  ): { messages: number; acks: number } {
    const ids = rootLeaseId
      ? (this.db
          .prepare(
            `SELECT id FROM messages WHERE created_at_ms < ? AND root_lease_id = ?`,
          )
          .all(cutoffMs, rootLeaseId) as Array<{ id: string }>)
      : (this.db
          .prepare(`SELECT id FROM messages WHERE created_at_ms < ?`)
          .all(cutoffMs) as Array<{ id: string }>);
    if (ids.length === 0) {
      return { messages: 0, acks: 0 };
    }
    const placeholders = ids.map(() => "?").join(",");
    const ackDel = this.db
      .prepare(
        `DELETE FROM acks WHERE message_id IN (${placeholders})`,
      )
      .run(...ids.map((r) => r.id));
    const msgDel = rootLeaseId
      ? this.db
          .prepare(
            `DELETE FROM messages WHERE created_at_ms < ? AND root_lease_id = ?`,
          )
          .run(cutoffMs, rootLeaseId)
      : this.db
          .prepare(`DELETE FROM messages WHERE created_at_ms < ?`)
          .run(cutoffMs);
    const messages = Number(msgDel.changes ?? 0);
    const acks = Number(ackDel.changes ?? 0);
    return { messages, acks };
  }

  /** Reclaim disk after deletes (WAL checkpoint + VACUUM). */
  compactStore(): void {
    this.db.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
    this.db.exec(`VACUUM;`);
  }
}

export function openMailbox(paths: HungryPaths): MailboxStore {
  return new MailboxStore(mailboxDbPath(paths), paths);
}

export function defaultDeliverForKind(kind: MessageKind): DeliverMode {
  switch (kind) {
    case "nudge":
      return "pty_then_hook";
    case "context":
    case "status":
    case "result":
    case "question":
    case "heartbeat":
      return "hook";
    default:
      return "hook";
  }
}