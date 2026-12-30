import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HungryPaths } from "../paths.js";
import { type AgentsStore, openAgentsStore } from "../orchestration/db.js";
import { agentsContextBlock } from "../orchestration/hook-drain.js";
import { isMoving } from "../session/rotation.js";
import { underLock } from "../state/file-lock.js";
import type { FsStateStore } from "../state/fs-store.js";
import { isProcessAlive, livePid } from "../state/processes.js";
import { isQuotaSpent } from "../scheduler/rollover-policy.js";
import type { LeaseRecord } from "../types.js";

/** A just-spawned child has no lease file until its session process starts. */
const SPAWN_GRACE_MS = 120_000;

/** Whether a child has reported and stopped, so that it owes nothing until it is written to again. */
function isDone(store: FsStateStore, agents: AgentsStore, child: LeaseRecord, above: string[]): boolean {
  if (isMoving(store, child)) return false;
  // It has reported, or it would be moving, and it may call no more tools.
  if (child.state === "ROLLING_OVER") return true;
  const reportedAt = agents.getLatestResultForChild(child.lease_id)?.created_at_ms;
  if (!reportedAt || (agents.lastMessageAtMs(child.lease_id, "to") ?? 0) > reportedAt) return false;
  // Until its turn ends and its own children are done, it may report again.
  if (awaitedChildren(store, agents, child.lease_id, above).length > 0) return false;
  // A harness without our hooks never says that a turn ended, so there a report from this stint is enough.
  return child.turn_ended_at_ms !== undefined || (!child.harness_session_id && reportedAt >= child.started_at_ms);
}

/** The children that may still report. `above` holds the sessions being asked about, in case parents form a loop. */
function awaitedChildren(store: FsStateStore, agents: AgentsStore, leaseId: string, above: string[] = []): string[] {
  const path = [...above, leaseId];
  const awaited = agents.listSpawnsForParent(leaseId).filter((spawn) => {
    if (spawn.ended_at_ms || path.includes(spawn.child_lease_id)) return false;
    try {
      const child = store.getLease(spawn.child_lease_id);
      if (!child) return Date.now() - spawn.created_at_ms < SPAWN_GRACE_MS;
      return livePid(child) !== undefined && !isDone(store, agents, child, path);
    } catch {
      // Its lease is refused, so it may well be running unless it has reported.
      return !agents.hasCurrentResult(spawn.child_lease_id);
    }
  });
  return awaited.map((spawn) => spawn.child_lease_id);
}

/** Marks a child's report as read and returns it with any other mail; nothing if none has reported. */
function takeReport(agents: AgentsStore, leaseId: string): string | undefined {
  return agentsContextBlock(agents.takeUnread(leaseId, true)) || undefined;
}

/** Names the stint on this account too: a watcher the last harness left behind can wake nobody here. */
function watcherFile(paths: HungryPaths, lease: LeaseRecord): string {
  return join(paths.orchestrationDir, "watchers", `${lease.lease_id}-${lease.started_at_ms}.pid`);
}

function watcherAlive(file: string): boolean {
  try {
    const owner = Number(readFileSync(file, "utf8"));
    return owner > 0 && isProcessAlive(owner);
  } catch {
    return false;
  }
}

/** What a parent runs in the background so that its harness wakes it on exit. */
export function waitInstruction(leaseId: string, cli?: string): string {
  if (cli === "opencode" || cli === "codex") {
    return "you are woken with each child's result, so carry on or end your turn. Do not poll or run `agents wait`.";
  }
  return (
    `Run \`hungry-agents agents wait --lease ${leaseId}\` as a background command (do not wait on it), then carry on or end your turn. ` +
    "It prints your child's result and exits, which wakes you. Start it again while other children are still working."
  );
}

/**
 * For harnesses whose Stop hook can only continue the turn (agy, grok): the text
 * to continue with, or undefined to let the parent stop.
 */
export function stopWakeDirective(input: {
  leaseId: string;
  alreadyContinued: boolean;
  store: FsStateStore;
  paths: HungryPaths;
}): string | undefined {
  const { leaseId, store, paths } = input;
  const lease = store.getLease(leaseId);
  if (!lease || isMoving(store, lease)) return undefined;
  const agents = openAgentsStore(paths);
  try {
    // A spent session may not run the command.
    const canWait = !isQuotaSpent(lease.state) && !watcherAlive(watcherFile(paths, lease));
    // Asked before the reports are read, as in `watchForChildMail`.
    const awaited = canWait ? awaitedChildren(store, agents, leaseId) : [];
    const report = takeReport(agents, leaseId);
    // A child that has just reported is likely ending its turn, so asking to wait for it is left to the next Stop.
    const asks = report
      ? awaited.some((child) => !agents.hasCurrentResult(child))
      : awaited.length > 0 && (!input.alreadyContinued || lease.wait_postponed);
    store.updateLease(leaseId, (l) => {
      l.wait_postponed = Boolean(report) && !asks;
    });
    const request = asks && `[hungry-agents] Child sessions are still running and nothing will wake you. ${waitInstruction(leaseId)}`;
    return [report, request].filter(Boolean).join("\n\n") || undefined;
  } finally {
    agents.close();
  }
}

/** One watcher per stint; returns the release function, or null if one is already running. */
function claimWatch(file: string): (() => void) | null {
  mkdirSync(dirname(file), { recursive: true });
  return underLock(file, () => {
    if (watcherAlive(file)) return null;
    writeFileSync(file, String(process.pid));
    return () => rmSync(file, { force: true });
  });
}

/**
 * Blocks until a child reports back, then returns the text to wake the parent with.
 * Returns undefined when there is nothing left to wait for, or the harness that
 * asked is gone or about to be.
 */
export async function watchForChildMail(input: {
  leaseId: string;
  store: FsStateStore;
  paths: HungryPaths;
  pollMs?: number;
}): Promise<string | undefined> {
  const { leaseId, store, paths } = input;
  const stint = store.getLease(leaseId);
  const release = stint && claimWatch(watcherFile(paths, stint));
  if (!release) return undefined;
  process.once("exit", release);

  const agents = openAgentsStore(paths);
  try {
    for (;;) {
      const lease = store.getLease(leaseId);
      if (!lease || !livePid(lease)) return undefined;
      if (lease.started_at_ms !== stint.started_at_ms || isMoving(store, lease)) return undefined;

      // Asked before the reports are read: one that lands in between would otherwise
      // leave nobody to wait for and nothing to say.
      const waiting = awaitedChildren(store, agents, leaseId).length > 0;

      const report = takeReport(agents, leaseId);
      if (report) return report;

      if (!waiting) return undefined;
      await new Promise((r) => setTimeout(r, input.pollMs ?? 2000));
    }
  } finally {
    agents.close();
    process.removeListener("exit", release);
    release();
  }
}
