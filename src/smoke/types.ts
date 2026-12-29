import type { CapabilityTier } from "../types.js";
import type { CollectorRunResult } from "../collectors/types.js";
import type { ChildSessionStatus, MessageRow } from "../orchestration/types.js";
import type { HarnessId } from "../types.js";

export type SmokeSeverity = "pass" | "warn" | "fail" | "skip";

export interface SmokeCheck {
  /** Stable id, e.g. `agy:hook:session_start` or `backend:rex:reachable` */
  id: string;
  harness?: HarnessId;
  backend?: string;
  severity: SmokeSeverity;
  detail: string;
  /** Actionable fix for humans / agents */
  hint?: string | undefined;
  evidence?: Record<string, unknown> | undefined;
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
  backends?: string[] | undefined;
  /** Probe hook subprocesses and backend reachability (no child spawns). */
  live?: boolean | undefined;
  /** Run real `spawn --detach` per harness × backend (requires parent lease). */
  liveSpawn?: boolean | undefined;
  /** Poll child output / agents DB after each live spawn. */
  validateSpawn?: boolean | undefined;
  /** Leave the children of a failed check running, to look at. */
  keepFailed?: boolean | undefined;
  spawnTimeoutMs?: number | undefined;
  spawnPollMs?: number | undefined;
  matrixOutput?: string | undefined;
  tier?: CapabilityTier | undefined;
  parentLeaseId?: string | undefined;
  /** Treat warnings as exit failure. */
  strict?: boolean | undefined;
  /** After validate-spawn, probe child account quota (agy usage, etc.). */
  childQuotaProbe?: boolean;
}

export type QuotaProbe = Pick<CollectorRunResult, "account_id" | "ok" | "status" | "error_msg" | "readings"> & {
  debug_payload?: unknown;
};

/** Everything known about one finished child, for an agent to debug it from. */
export interface ChildIntrospectionBundle {
  harness: HarnessId;
  backend: string;
  child_lease_id: string;
  parent_lease_id: string;
  root_lease_id: string;
  spawn_id: string | null;
  rex_block_id: string | null;
  child_status: ChildSessionStatus;
  result_message: MessageRow | null;
  recent_messages_from_child: MessageRow[];
  parent_mail_preview: { unread_count: number; pending_for_hook: MessageRow[]; hook_context_block: string };
  terminal_output: { source: string | null; chars: number; text: string };
  quota_probe: QuotaProbe | null;
  cli_hints: string[];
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
  child_sessions?: ChildIntrospectionBundle[] | undefined;
}

/** Runs with these variables set, then puts back what was there. */
export async function withEnv<T>(values: Record<string, string>, run: () => T | Promise<T>): Promise<T> {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
