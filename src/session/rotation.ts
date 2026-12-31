import { existsSync, readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { preferredName } from "../harness/session-name.js";
import { withAgentsStore } from "../orchestration/db.js";
import { resolveRootLeaseId } from "../orchestration/root-lease.js";
import type { HungryPaths } from "../paths.js";
import { atBestTier } from "../scheduler/recovery.js";
import { isQuotaSpent } from "../scheduler/rollover-policy.js";
import { FsStateStore } from "../state/fs-store.js";
import { livePid, type LiveProcess, liveProcess, machineId, startOf } from "../state/processes.js";
import type {
    CandidateEvaluation,
    CapabilityTier,
    HungryConfig,
    LeaseRecord,
} from "../types.js";
import {
  buildImportedSessionMarkdown,
  locateProviderSession,
  writeImportedSessionHandoff,
} from "./cross-provider-resume.js";
import type { SessionTask } from "./launch-request.js";

/** A launch or session that ended because no account had quota for it. */
export const EXIT_QUOTA_ROLLOVER = 75;

/** Gives a Stop hook time to continue the turn before we call it over. */
const SETTLE_MS = 3_000;
/** A spent or handed-off session that has gone this long without a hook is stuck. */
const IDLE_MS = 5 * 60_000;
/** How long an account we just left stays out, whatever its meter says. */
const LEFT_ACCOUNT_HOLD_MS = 15 * 60_000;

/**
 * Whether this account's stint left a handoff. The file counts however it was
 * written: agents may write it directly instead of calling checkpoint_handoff.
 */
export function hasFreshHandoff(lease: LeaseRecord, handoffFile: string): boolean {
  const path = lease.handoff_path ?? handoffFile;
  return existsSync(path) && statSync(path).mtimeMs >= lease.started_at_ms;
}

/** Whether the agent asked to move, or left a handoff on a draining account. */
export function isHandedOff(lease: LeaseRecord, handoffFile: string): boolean {
  if (lease.move_requested) return true;
  return !lease.finished && lease.state === "DRAINING" && hasFreshHandoff(lease, handoffFile);
}

/** Whether a running harness should be stopped, so that the session can move, or end if its task is finished. */
export function isRotationDue(lease: LeaseRecord, nowMs: number, handoffFile: string): boolean {
  if (!isQuotaSpent(lease.state) && !isHandedOff(lease, handoffFile)) return false;
  const ended = lease.turn_ended_at_ms;
  if (ended) return nowMs - ended >= SETTLE_MS;
  // An interrupted turn never says that it ended.
  return nowMs - lease.heartbeat_at_ms >= IDLE_MS;
}

/** A child that has reported, and been given nothing since, has nothing to carry over. */
export function hasReported(paths: HungryPaths, leaseId: string): boolean {
  return withAgentsStore(paths, (agents) => agents.hasCurrentResult(leaseId));
}

/** Whether the session has nothing to carry over: a child has reported, or a root has said so. */
export function isFinished(paths: HungryPaths, lease: LeaseRecord): boolean {
  return lease.finished === true || hasReported(paths, lease.lease_id);
}

/** Whether a spent or handed-off session has something to carry over to another account. */
export function hasWorkLeft(store: FsStateStore, lease: LeaseRecord): boolean {
  return lease.move_requested === true || !isFinished(store.paths, lease);
}

/**
 * Whether this session goes on from another account. Its harness is about to be
 * stopped, and whatever that is told now is lost with it.
 */
export function isMoving(store: FsStateStore, lease: LeaseRecord): boolean {
  if (lease.between_accounts) return true;
  if (!isQuotaSpent(lease.state) && !isHandedOff(lease, store.handoffFilePath(lease.lease_id))) return false;
  return hasWorkLeft(store, lease);
}

export function notifyParent(paths: HungryPaths, leaseId: string, body: string): void {
  withAgentsStore(paths, (agents) => {
    const spawn = agents.getSpawnByChild(leaseId);
    if (!spawn) return;
    agents.insertMessage({
      root_lease_id: spawn.root_lease_id,
      from_lease_id: leaseId,
      to_lease_id: spawn.parent_lease_id,
      kind: "status",
      deliver: "hook",
      body,
    });
  });
}

export function rotationPrompt(
  task: SessionTask,
  handoffPath: string | null,
  transcriptPath: string | null,
  spent: boolean,
): string {
  const parts = [
    spent
      ? "Continue this task. The session ran out of quota on its previous account and has been moved to this one."
      : "Continue this task. The session handed off before its account reached the limit, and this is the new session. Any request to rotate or move has been carried out: do not move again unless asked anew. If the handoff says nothing is left to do, say so and wait.",
  ];
  const original = task.args[task.promptAt];
  if (original) parts.push(`## Original task\n\n${original}`);
  if (transcriptPath) {
    parts.push(
      `The previous transcript is at ${transcriptPath}. Read it before doing anything else, starting from the end if it is long.`,
    );
  }
  if (handoffPath && existsSync(handoffPath)) {
    parts.push(
      `## Handoff (\`${handoffPath}\`)\n\n${readFileSync(handoffPath, "utf8").trim()}`,
    );
  }
  return parts.join("\n\n");
}

/** Best effort: the old harness's transcript, as a file the next one can read, and its name. */
export function exportSession(
  config: HungryConfig,
  paths: HungryPaths,
  lease: LeaseRecord,
): { transcript: string | null; name: string | undefined } {
  let transcript: string | null = null;
  let shown: string | null = null;
  try {
    const located = lease.harness_session_id
      ? locateProviderSession(config, paths, lease.harness_session_id, { cli: lease.cli, cliFirst: true })
      : null;
    if (located) {
      shown = located.title;
      transcript = writeImportedSessionHandoff(paths, located.sessionId, buildImportedSessionMarkdown(located));
    }
  } catch {
    // The handoff file still carries the task on.
  }
  return { transcript, name: preferredName(lease.cli, shown, lease.session_name) ?? undefined };
}

/**
 * Where a move the agent asked for goes: another free account if there is one,
 * otherwise a new session on the same one. It never waits, since the account
 * it is on still works.
 */
export function pickRequestedMove(
  candidates: CandidateEvaluation[],
  current: LeaseRecord,
  held: Map<string, number>,
  nowMs: number = Date.now(),
): CandidateEvaluation | null {
  const others = atBestTier(candidates.filter(
    (c) =>
      c.eligible &&
      c.account_id !== current.account_id &&
      (held.get(c.account_id) ?? 0) <= nowMs,
  ));
  return (
    others.find((c) => c.cli === current.cli) ??
    others[0] ??
    candidates.find((c) => !c.model_refused && c.account_id === current.account_id) ??
    null
  );
}

export function heldAccounts(lease: LeaseRecord): Map<string, number> {
  return new Map(
    (lease.left_accounts ?? []).map((l) => [
      l.account_id,
      l.at_ms + LEFT_ACCOUNT_HOLD_MS,
    ]),
  );
}

/** Marks the session as between accounts: it holds no account while it waits. */
export function leaveAccount(store: FsStateStore, leaseId: string): LeaseRecord | null {
  return store.updateLease(leaseId, (l) => {
    l.left_accounts = [
      ...(l.left_accounts ?? []).filter((a) => a.account_id !== l.account_id),
      { account_id: l.account_id, at_ms: Date.now() },
    ];
    l.between_accounts = true;
  });
}

/**
 * Moves the lease to a new account. The id stays, so the parent, running
 * children and unread messages all still find this session.
 */
export function moveLease(
  store: FsStateStore,
  leaseId: string,
  to: Pick<CandidateEvaluation, "account_id" | "cli" | "model_spec" | "model_tier">,
  graceCalls: number,
): LeaseRecord | null {
  return store.updateLease(leaseId, (l) => {
    // Burn already spent stays charged to the account that spent it.
    for (const turn of l.turns) turn.account_id ??= l.account_id;
    const now = Date.now();
    l.account_id = to.account_id;
    l.cli = to.cli;
    l.model_id = to.model_spec.model ?? null;
    l.model_tier = to.model_tier;
    l.state = "ACTIVE";
    l.grace_remaining = graceCalls;
    l.started_at_ms = now;
    l.heartbeat_at_ms = now;
    l.handoff_path = null;
    l.between_accounts = false;
    delete l.turn_ended_at_ms;
    delete l.move_requested;
    delete l.finished;
    delete l.handoff_nudged;
    delete l.notified_state;
    // Kept, so `resume-session <old id>` still finds this lease.
    if (l.harness_session_id) l.earlier_session_ids = [...(l.earlier_session_ids ?? []), l.harness_session_id];
    delete l.harness_session_id;
  });
}

/** The process a resumed session runs in, and the parent it was asked to move under, if any. */
interface ResumeRun {
  tier: CapabilityTier;
  pid: number;
  worktree_path: string;
  grace_remaining: number;
  parent_lease_id?: string | undefined;
}

function cannotResume(lease: LeaseRecord, { pid, sure }: LiveProcess): string {
  const id = lease.lease_id.slice(0, 8);
  if (!sure) {
    return `Cannot tell whether session ${id} is still running, as pid ${pid} on ${lease.host}. If that process is the session, end it, then resume again. Otherwise start a copy: hungry-agents resume-session ${lease.harness_session_id ?? "<session-id>"}`;
  }
  if (pid !== lease.pid) return `The CLI of session ${id} is still running, as pid ${pid}. End it, then resume again.`;
  return `Session ${id} is still running, so there is nothing to resume. To move it, run \`hungry-agents handoff --move\` inside it.`;
}

/**
 * Reopens a stopped session under its own lease, as a move does, so it keeps its
 * place in the tree. The check and the claim share the lock: of two resumes, one wins.
 */
export function reopenLease(
  store: FsStateStore,
  leaseId: string,
  to: Parameters<typeof moveLease>[2],
  { grace_remaining, parent_lease_id, ...run }: ResumeRun,
): LeaseRecord {
  const owner = { pid_started: startOf(run.pid), host: hostname(), machine: machineId() };
  const reopened = store.updateLease(leaseId, (l) => {
    const live = liveProcess(l);
    if (live) throw new Error(cannotResume(l, live));
    Object.assign(l, run, owner, { state: "ACTIVE", ended_at_ms: null, exit_code: null });
    delete l.harness;
    if (parent_lease_id) l.parent_lease_id = parent_lease_id;
    delete l.left_accounts;
    delete l.window_name;
    delete l.rex_block;
  });
  if (!reopened) throw new Error(`Lease "${leaseId}" no longer exists. See \`hungry-agents handoffs\`.`);
  moveLease(store, leaseId, to, grace_remaining);
  // It opens at an idle prompt, unless a hook says that a turn is running.
  return store.updateLease(leaseId, (l) => {
    l.turn_ended_at_ms = Date.now();
  })!;
}

const isUp = (lease: LeaseRecord): boolean => lease.state !== "EXITED" && livePid(lease) !== undefined;

/**
 * Tells children still at work that their parent is back. A reported child is
 * left alone, since mail from a parent reopens its task.
 */
function tellChildren(store: FsStateStore, parentId: string): void {
  const waiting = store
    .listAllLeases()
    .filter((l) => l.parent_lease_id === parentId && isUp(l) && !hasReported(store.paths, l.lease_id));
  withAgentsStore(store.paths, (agents) => {
    for (const child of waiting) {
      agents.insertMessage({
        root_lease_id: resolveRootLeaseId(store, parentId) ?? parentId,
        from_lease_id: parentId,
        to_lease_id: child.lease_id,
        kind: "status",
        deliver: "hook",
        body: `Your parent session ${parentId.slice(0, 8)} is running again and can reply. What you posted to it while it was stopped reaches it now.`,
      });
    }
  });
}

/**
 * Tells the sessions around a resumed one: its parent that it is back, its
 * children the same, and the session itself where it stands.
 */
export function announceResume(store: FsStateStore, lease: LeaseRecord): void {
  tellChildren(store, lease.lease_id);
  const parentId = lease.parent_lease_id;
  if (!parentId) return;
  const parent = store.getLease(parentId);
  const up = parent && isUp(parent);
  store.updateLease(lease.lease_id, (l) => {
    l.pending_notice = up
      ? `[hungry-agents] You have been resumed as a child of session ${parentId.slice(0, 8)}. Report status and results with post_to_parent or \`hungry-agents agents post\`.`
      : `[hungry-agents] You have been resumed, but your parent session ${parentId.slice(0, 8)} is not running. Do not wait for replies. ` +
        (parent
          ? "What you post to it is kept, and delivered if it is resumed."
          : "Its record is gone, so nothing you post will be delivered; give your result to the user.");
  });
  notifyParent(store.paths, lease.lease_id, "Resumed after stopping, under the same lease id.");
}
