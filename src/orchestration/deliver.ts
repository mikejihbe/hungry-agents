import { HungryPaths } from "../paths.js";
import { MailboxStore } from "./db.js";
import { resolveTerminalBackend } from "./terminal-backends/registry.js";
import { TerminalSpawnHandle } from "./terminal-backends/types.js";
import { SpawnRow } from "./types.js";

export function spawnRowToHandle(row: SpawnRow): TerminalSpawnHandle | null {
  if (!row.backend_handle_json) return null;
  try {
    const parsed = JSON.parse(row.backend_handle_json) as Record<string, unknown>;
    return {
      backend_id: row.terminal_backend,
      handle_json: parsed,
      tail_log_path: row.tail_log_path,
    };
  } catch {
    return null;
  }
}

/**
 * Attempt PTY/nudge delivery for a message already inserted in the mailbox.
 */
export async function deliverNudgeForSpawn(
  paths: HungryPaths,
  spawn: SpawnRow,
  input: { body: string; submit?: boolean },
): Promise<{ delivered: boolean; detail?: string }> {
  const backend = resolveTerminalBackend(spawn.terminal_backend);
  if (!backend.available(paths)) {
    return {
      delivered: false,
      detail: `terminal backend "${spawn.terminal_backend}" is not available`,
    };
  }
  const handle = spawnRowToHandle(spawn);
  if (!handle) {
    return {
      delivered: false,
      detail: "no backend handle on spawn record",
    };
  }
  return backend.deliverNudge(paths, handle, {
    child_lease_id: spawn.child_lease_id,
    body: input.body,
    submit: input.submit,
  });
}

export function recordPtyAck(
  mailbox: MailboxStore,
  messageId: string,
  delivered: boolean,
  detail?: string,
): void {
  mailbox.insertAck({
    message_id: messageId,
    ack_type: delivered ? "pty_injected" : "pty_failed",
    detail: detail ?? null,
  });
}