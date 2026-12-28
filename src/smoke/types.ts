import type { HarnessId } from "../types.js";
import type { ChildIntrospectionBundle } from "./child-introspect.js";

export type SmokeSeverity = "pass" | "warn" | "fail" | "skip";

export interface SmokeCheck {
  /** Stable id, e.g. `agy:hook:session_start` or `backend:rex:reachable` */
  id: string;
  harness?: HarnessId;
  backend?: string;
  severity: SmokeSeverity;
  detail: string;
  /** Actionable fix for humans / agents */
  hint?: string;
  evidence?: Record<string, unknown>;
}

/** Makes checks about one subject; a check that is just true or false passes or fails. */
export function checksAbout(idPrefix: string, subject: { harness?: HarnessId; backend?: string } = {}) {
  return (
    name: string,
    result: SmokeSeverity | boolean,
    detail: string,
    extra: Pick<SmokeCheck, "hint" | "evidence"> = {},
  ): SmokeCheck => ({
    id: `${idPrefix}:${name}`,
    ...subject,
    severity: typeof result === "string" ? result : result ? "pass" : "fail",
    detail,
    ...extra,
  });
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
  /** Leave the children of a failed check running, to look at. */
  keepFailed?: boolean;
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
