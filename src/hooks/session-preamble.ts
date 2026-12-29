import { FsStateStore } from "../state/fs-store.js";
import type { HungryConfig } from "../types.js";
import { waitInstruction } from "./mail-watch.js";
import { canaryNote } from "./canary.js";
import { isInsideRexTerminal } from "../orchestration/terminal-backends/rex-cli.js";

/** Short SessionStart context so leased agy/claude sessions know how to spawn children without printenv. */
export function buildHungryAgentsSessionPreamble(
  leaseId: string,
  config: HungryConfig,
  store: FsStateStore,
): string | null {
  const lease = store.getLease(leaseId);
  if (!lease) return null;
  const account = config.accounts.find((a) => a.id === lease.account_id);
  const accountLabel = account?.id ?? lease.account_id;
  const rex = isInsideRexTerminal();
  const terminalHint = rex
    ? "terminal: Rex (REX_BLOCK). Spawn with --terminal-backend rex from an unsandboxed shell if agy blocks ~/Library."
    : "terminal: local.";
  return [
    "[hungry-agents] Quota-managed session active.",
    `Lease ${leaseId} · account ${accountLabel} · tier ${lease.tier} · ${terminalHint}`,
    "Running low on quota is not a reason to stop and wait: record a handoff (MCP `checkpoint_handoff`, or `hungry-agents handoff --summary \"…\"`) and end your turn, and the session moves to another account. If the user asks to rotate, move or switch to a new session or account, do this with `move` (`--move`) and end your turn; you can do it at any time. A finished task needs no handoff: just end your turn, and a child posts its result first.",
    "Delegate subtasks via MCP `spawn_child` or `hungry-agents spawn --tier <low|medium|high|max> --prompt \"…\" --detach`.",
    "After you accept a child's result, close it with MCP `close_child` or `hungry-agents agents close --child <lease>`.",
    "Do not use the host in-process subagent/Task tools for quota-routed children.",
    "Child workers: report completion via MCP `post_to_parent` (`kind=\"result\"`, `outcome=\"succeeded|failed\"`, `body=\"…\"`) or `hungry-agents agents post --kind result --outcome succeeded|failed --body \"…\"`; parent integrates via hooks.",
    ...(lease.cli === "claude"
      ? []
      : [`Parents: after spawning children, ${waitInstruction(leaseId, lease.cli)}`]),
    ...[canaryNote("session")].filter((n): n is string => n !== null),
  ].join("\n");
}