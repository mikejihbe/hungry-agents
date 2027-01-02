import type { HungryPaths } from "../../paths.js";
import type { FsStateStore } from "../../state/fs-store.js";
import type { LeaseRecord } from "../../types.js";
import type { AgentsStore } from "../db.js";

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

/** A child about to be started: what was asked for, and what we chose for it. */
export interface SpawnPlan {
  paths: HungryPaths;
  store: FsStateStore;
  parentLeaseId: string;
  rootLeaseId: string;
  spawnId: string;
  detached: boolean;
  chosen: Pick<LeaseRecord, "cli" | "account_id">;
  interactive: boolean;
  /** What the caller calls the child (harness session name / Rex block label). */
  label: string | undefined;
  /** Spawn prompt or spec body; Rex uses this for the leftnav window title. */
  taskPrompt: string | undefined;
  /** Whether to show a new window; the backend decides when unset. */
  focus: boolean | undefined;
  node: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  leaseOutFile: string;
}

/** What starting a child told us; each terminal backend knows different things. */
export interface StartedChild {
  pid: number | null;
  handle?: TerminalSpawnHandle;
  /** Where the child's output is logged, once its lease is known. */
  tailPath?: (childLeaseId: string) => string;
  failed?: boolean;
}

export const notAvailable = ({ id, label }: Pick<TerminalBackend, "id" | "label">): Error =>
  new Error(`Terminal backend "${id}" is not available (${label})`);

/**
 * Where a child CLI runs (PTY, multiplexer pane, etc.), from its start to its close.
 * Core orchestration (SQLite IPC + hooks) needs only `hooks_only`, which starts
 * plain processes; what is optional here is what that one goes without.
 */
export interface TerminalBackend {
  /** Stable id (`internal`, `hooks_only`, or an add-on's own). */
  id: string;
  /** Shown in doctor / `agents status`. */
  label: string;
  /** Its children get a terminal of their own, so they are interactive unless told otherwise. */
  hasTerminal?: boolean;
  /** When false, spawn falls back or refuses PTY features only — IPC still works. */
  available(paths: HungryPaths): boolean;
  /** Gets ready to start a child, or throws why it can't. Returns whether the child will be detached. */
  prepare(paths: HungryPaths, rootLeaseId: string, detach: boolean | undefined): Promise<boolean>;
  start(plan: SpawnPlan): StartedChild | Promise<StartedChild>;
  /** Cleans up after a child that never reported in. Returns what was learned and what to try next. */
  abandon?(handle: TerminalSpawnHandle): string;
  /** Closes a child's window. Undefined when the handle names none. */
  close?(handle: TerminalSpawnHandle): { closed: boolean; detail: string } | undefined;
  /** Inject a short wake line (nudge). No-op when unavailable. */
  deliverNudge(
    paths: HungryPaths,
    handle: TerminalSpawnHandle,
    input: { child_lease_id: string; body: string; submit?: boolean },
  ): Promise<TerminalNudgeResult>;
  /** Optional tail/scrollback for supervisor fallback; primary UX may live in the host UI. */
  readTail?(paths: HungryPaths, handle: TerminalSpawnHandle, lines: number): string | null;

  /** The id of the terminal this process runs in, when it is one of this backend's. */
  hostId?(env: NodeJS.ProcessEnv): string | undefined;
  /** Shows the terminal this process runs in as a child's. Undefined when it can't be found. */
  adopt?(
    agents: AgentsStore,
    child: Pick<SpawnPlan, "store" | "rootLeaseId" | "parentLeaseId" | "chosen"> & { seq: number },
    env: NodeJS.ProcessEnv,
  ): TerminalSpawnHandle | undefined;
  /** Shows a session's name on the window this process runs in, unless the user named it (`previous` is our last name). */
  name?(env: NodeJS.ProcessEnv, name: string, previous: string | undefined): void;
  /** Looks up where running sessions are, for a person to find them. */
  locator?(env: NodeJS.ProcessEnv): (lease: LeaseRecord, pid: number) => string | null;
}
