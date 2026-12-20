export const MESSAGE_KINDS = [
  "nudge",
  "context",
  "status",
  "result",
  "question",
  "heartbeat",
] as const;

export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const DELIVER_MODES = ["hook", "pty", "pty_then_hook"] as const;
export type DeliverMode = (typeof DELIVER_MODES)[number];

export const ACK_TYPES = [
  "hook_presented",
  "pty_injected",
  "pty_failed",
] as const;

export type AckType = (typeof ACK_TYPES)[number];

/** Built-in terminal backend ids; add-ons use their own stable string ids. */
export const BUILTIN_TERMINAL_BACKEND_IDS = [
  "hooks_only",
  "internal",
] as const;

export type BuiltinTerminalBackendId =
  (typeof BUILTIN_TERMINAL_BACKEND_IDS)[number];

export const RESULT_OUTCOMES = ["succeeded", "failed", "abandoned"] as const;
export type ResultOutcome = (typeof RESULT_OUTCOMES)[number];

export const SUSPICION_LEVELS = [
  "ok",
  "heartbeat_stale",
  "zombie",
  "awaiting_result",
  "idle_maybe_stuck",
  "ipc_stale",
] as const;

export type SuspicionLevel = (typeof SUSPICION_LEVELS)[number];

export interface MessageRow {
  id: string;
  root_lease_id: string;
  from_lease_id: string;
  to_lease_id: string;
  kind: MessageKind;
  deliver: DeliverMode;
  body: string;
  metadata_json: string | null;
  created_at_ms: number;
}

export interface SpawnRow {
  spawn_id: string;
  root_lease_id: string;
  parent_lease_id: string;
  child_lease_id: string;
  spawn_seq: number;
  terminal_backend: string;
  backend_handle_json: string | null;
  activity_state: string | null;
  activity_at_ms: number | null;
  tail_log_path: string | null;
  created_at_ms: number;
  ended_at_ms: number | null;
}

export interface ChildSessionStatus {
  child_lease_id: string;
  parent_lease_id: string | null;
  spawn_id: string | null;
  terminal_backend: string | null;
  account_id: string;
  cli: string;
  tier: string;
  lease_state: string;
  pid: number;
  process_alive: boolean;
  last_heartbeat_ms: number;
  last_ipc_out_ms: number | null;
  last_ipc_in_ms: number | null;
  unread_to_child: number;
  unread_to_parent: number;
  has_result: boolean;
  activity_state: string | null;
  activity_at_ms: number | null;
  suspicion: SuspicionLevel;
  suspicion_detail: string;
  tail_available: boolean;
}