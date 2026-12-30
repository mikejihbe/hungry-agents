import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HungryPaths } from "../paths.js";
import { type AgentsStore, openAgentsStore } from "../orchestration/db.js";
import { agentsContextBlock } from "../orchestration/hook-drain.js";
import { isMoving } from "../session/rotation.js";
import { underLock } from "../state/file-lock.js";
import { type FsStateStore, isProcessAlive } from "../state/fs-store.js";
import type { LeaseRecord } from "../types.js";

/** A just-spawned child has no lease file until its session process starts. */
const SPAWN_GRACE_MS = 120_000;

/** Whether a child has reported and stopped, so that it owes nothing until its parent writes to it again. */
function isDone(agents: AgentsStore, child: LeaseRecord): boolean {
  const reportedAt = agents.getLatestResultForChild(child.lease_id)?.created_at_ms;
  if (!reportedAt || (agents.lastMessageAtMs(child.lease_id, "to") ?? 0) > reportedAt) return false;
  // In the turn it reported from, it may report again. A harness without our hooks never says that its turn ended.
  const hooked = child.harness_session_id ?? child.earlier_session_ids;
  return !hooked || (child.turn_ended_at_ms ?? 0) >= reportedAt;
}

function awaitingChildren(store: FsStateStore, agents: AgentsStore, leaseId: string): boolean {
  return agents.listSpawnsForParent(leaseId).some((spawn) => {
    if (spawn.ended_at_ms) return false;
    const child = store.getLease(spawn.child_lease_id);
    if (!child) return Date.now() - spawn.created_at_ms < SPAWN_GRACE_MS;
    return isProcessAlive(child.pid) && !isDone(agents, child);
  });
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
    // Asked before the reports are read, as in `watchForChildMail`.
    const unwatched = awaitingChildren(store, agents, leaseId) && !watcherAlive(watcherFile(paths, lease));
    const report = takeReport(agents, leaseId);
    // The next Stop is a continued one, which is not told to wait, so this one says it as well.
    if (report) return unwatched ? `${report}\n\n${waitInstruction(leaseId)}` : report;
    if (input.alreadyContinued || !unwatched) return undefined;
    return `[hungry-agents] Child sessions are still running and nothing will wake you. ${waitInstruction(leaseId)}`;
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
      if (!lease || !isProcessAlive(lease.pid)) return undefined;
      if (lease.started_at_ms !== stint.started_at_ms || isMoving(store, lease)) return undefined;

      // Asked before the reports are read: one that lands in between would otherwise
      // leave nobody to wait for and nothing to say.
      const waiting = awaitingChildren(store, agents, leaseId);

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
