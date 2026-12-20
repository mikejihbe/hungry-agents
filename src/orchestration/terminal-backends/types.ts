import { HungryPaths } from "../../paths.js";

/** Stable id for a terminal/session integration (`internal`, `hooks_only`, or an add-on). */
export type TerminalBackendId = string;

export interface TerminalSpawnHandle {
  backend_id: TerminalBackendId;
  /** Opaque to hungry-agents core; interpreted only by the owning backend. */
  handle_json: Record<string, unknown>;
  tail_log_path?: string | null;
}

export interface TerminalNudgeInput {
  child_lease_id: string;
  body: string;
  submit?: boolean;
}

export interface TerminalNudgeResult {
  delivered: boolean;
  detail?: string;
}

export interface TerminalActivityUpdate {
  state: string | null;
  at_ms: number;
}

/**
 * Optional integration that owns where a child CLI runs (PTY, multiplexer pane, etc.).
 * Core orchestration (SQLite IPC + hooks) works without any backend (`hooks_only`).
 */
export interface TerminalBackend {
  id: TerminalBackendId;
  /** Shown in doctor / `mailbox status`. */
  label: string;
  /** When false, spawn falls back or refuses PTY features only — IPC still works. */
  available(paths: HungryPaths): boolean;
  /**
   * Future: start child under this backend. Not required for `hooks_only`.
   */
  spawn?(): Promise<TerminalSpawnHandle>;
  /** Inject a short wake line (nudge). No-op when unavailable. */
  deliverNudge(
    paths: HungryPaths,
    handle: TerminalSpawnHandle,
    input: TerminalNudgeInput,
  ): Promise<TerminalNudgeResult>;
  /** Optional tail/scrollback for supervisor fallback; primary UX may live in the host UI. */
  readTail?(
    handle: TerminalSpawnHandle,
    lines: number,
  ): Promise<{ text: string; source: string } | null>;
}