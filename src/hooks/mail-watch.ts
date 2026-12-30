import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HungryPaths } from "../paths.js";
import { AgentsStore, openAgentsStore } from "../orchestration/db.js";
import { agentsContextBlock } from "../orchestration/hook-drain.js";
import { resolveRootLeaseId } from "../orchestration/root-lease.js";
import { FsStateStore, isProcessAlive } from "../state/fs-store.js";

/** Messages that should not wait for the parent's next turn. */
const WAKE_KINDS = new Set(["result", "question"]);
/** A just-spawned child has no lease file until its session process starts. */
const SPAWN_GRACE_MS = 120_000;

function awaitingChildren(
  store: FsStateStore,
  agents: AgentsStore,
  rootLeaseId: string,
  leaseId: string,
): boolean {
  return agents.listSpawnsForRoot(rootLeaseId).some((spawn) => {
    if (spawn.parent_lease_id !== leaseId || spawn.ended_at_ms) return false;
    // A child that has reported owes nothing until the parent writes to it again.
    const result = agents.getLatestResultForChild(spawn.child_lease_id);
    const asked = agents.lastMessageAtMs(spawn.child_lease_id, "to");
    if (result && (asked ?? 0) <= result.created_at_ms) return false;
    try {
      const child = store.getLease(spawn.child_lease_id);
      if (!child) return Date.now() - spawn.created_at_ms < SPAWN_GRACE_MS;
      return isProcessAlive(child.pid);
    } catch {
      // Its lease is refused, so it may well be running.
      return true;
    }
  });
}

/** Marks a child's report as read and returns it with any other mail; nothing if none has reported. */
function takeReport(agents: AgentsStore, leaseId: string): string | undefined {
  const pending = agents.listPendingForHook(leaseId);
  if (!pending.some((m) => WAKE_KINDS.has(m.kind))) return undefined;
  agents.markHookPresented(pending.map((m) => m.id));
  return agentsContextBlock(pending);
}

function watcherFile(paths: HungryPaths, leaseId: string): string {
  return join(paths.orchestrationDir, "watchers", `${leaseId}.pid`);
}

function watcherAlive(paths: HungryPaths, leaseId: string): boolean {
  try {
    const owner = Number(readFileSync(watcherFile(paths, leaseId), "utf8"));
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
  const root = resolveRootLeaseId(store, leaseId);
  if (!root) return undefined;
  const agents = openAgentsStore(paths);
  try {
    // Asked before the reports are read, as in `watchForChildMail`.
    const waiting = awaitingChildren(store, agents, root, leaseId);
    const report = takeReport(agents, leaseId);
    if (report) return report;
    if (input.alreadyContinued || watcherAlive(paths, leaseId) || !waiting) return undefined;
    return `[hungry-agents] Child sessions are still running and nothing will wake you. ${waitInstruction(leaseId)}`;
  } finally {
    agents.close();
  }
}

/** One watcher per lease; returns the release function, or null if one is already running. */
function claimWatch(paths: HungryPaths, leaseId: string): (() => void) | null {
  const file = watcherFile(paths, leaseId);
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return () => rmSync(file, { force: true });
    } catch {
      if (watcherAlive(paths, leaseId)) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

/**
 * Blocks until a child reports back, then returns the text to wake the parent with.
 * Returns undefined when there is nothing left to wait for.
 */
export async function watchForChildMail(input: {
  leaseId: string;
  store: FsStateStore;
  paths: HungryPaths;
  pollMs?: number;
}): Promise<string | undefined> {
  const { leaseId, store, paths } = input;
  const release = claimWatch(paths, leaseId);
  if (!release) return undefined;
  process.once("exit", release);

  const agents = openAgentsStore(paths);
  try {
    for (;;) {
      const lease = store.getLease(leaseId);
      if (!lease || !isProcessAlive(lease.pid)) return undefined;

      // Asked before the reports are read: one that lands in between would otherwise
      // leave nobody to wait for and nothing to say.
      const root = resolveRootLeaseId(store, leaseId);
      const waiting = root && awaitingChildren(store, agents, root, leaseId);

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
