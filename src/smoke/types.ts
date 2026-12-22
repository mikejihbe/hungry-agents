import { HarnessId } from "../types.js";
import { TerminalBackendId } from "../orchestration/terminal-backends/types.js";
import type { ChildIntrospectionBundle } from "./child-introspect.js";

export type SmokeSeverity = "pass" | "warn" | "fail" | "skip";

export interface SmokeCheck {
  /** Stable id, e.g. `agy:hook:session_start` or `backend:rex:reachable` */
  id: string;
  harness?: HarnessId;
  backend?: TerminalBackendId | "all";
  severity: SmokeSeverity;
  detail: string;
  /** Actionable fix for humans / agents */
  hint?: string;
  evidence?: Record<string, unknown>;
}

export interface SmokeRunOptions {
  harnesses?: HarnessId[];
  backends?: string[];
  /** Probe hook subprocesses and backend reachability (no child spawns). */
  live?: boolean;
  /** Run real `spawn --detach` per harness × backend (requires parent lease). */
  liveSpawn?: boolean;
  /** Poll child output / agents DB after each live spawn. */
  validateSpawn?: boolean;
  spawnTimeoutMs?: number;
  spawnPollMs?: number;
  matrixOutput?: string;
  tier?: string;
  parentLeaseId?: string;
  /** Treat warnings as exit failure. */
  strict?: boolean;
  /** After validate-spawn, probe child account quota (agy usage, etc.). */
  childQuotaProbe?: boolean;
}

export interface SmokeReport {
  ok: boolean;
  mode: "offline" | "live" | "live_spawn";
  harnesses: HarnessId[];
  backends_tested: string[];
  checks: SmokeCheck[];
  /** Paste into agent chats for iteration */
  agent_feedback: string;
  /** Populated when --validate-spawn / --matrix runs post-spawn checks */
  child_sessions?: ChildIntrospectionBundle[];
}