import type { HungryPaths } from "../../paths.js";

/** Where a child runs. Only the backend that made it knows what else is in it. */
export interface TerminalSpawnHandle {
  block_id?: string;
  window_id?: string | null;
  child_lease_id?: string;
  /** The user's own terminal, which closing the child must leave open. */
  borrowed?: boolean;
  /** Holds the child's environment until its launcher has read it. */
  env_file?: string;
  [field: string]: unknown;
}

/** The handle on a spawn row; empty when there is none. */
export function parseHandle(json: string | null): TerminalSpawnHandle {
  try {
    return (JSON.parse(json ?? "{}") as TerminalSpawnHandle | null) ?? {};
  } catch {
    return {};
  }
}

export interface TerminalNudgeResult {
  delivered: boolean;
  detail?: string;
}

/**
 * Optional integration that owns where a child CLI runs (PTY, multiplexer pane, etc.).
 * Core orchestration (SQLite IPC + hooks) works without any backend (`hooks_only`).
 */
export interface TerminalBackend {
  /** Stable id (`internal`, `hooks_only`, or an add-on's own). */
  id: string;
  /** Shown in doctor / `agents status`. */
  label: string;
  /** When false, spawn falls back or refuses PTY features only — IPC still works. */
  available(paths: HungryPaths): boolean;
  /** Inject a short wake line (nudge). No-op when unavailable. */
  deliverNudge(
    paths: HungryPaths,
    handle: TerminalSpawnHandle,
    input: { child_lease_id: string; body: string; submit?: boolean },
  ): Promise<TerminalNudgeResult>;
  /** Optional tail/scrollback for supervisor fallback; primary UX may live in the host UI. */
  readTail?(paths: HungryPaths, handle: TerminalSpawnHandle, lines: number): string | null;
}
