import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import { livePid } from "../state/processes.js";
import type { LeaseRecord } from "../types.js";
import { openAgentsStore } from "./db.js";
import { preferredName } from "../harness/session-name.js";
import { resolveRootLeaseId } from "./root-lease.js";
import { readClaudeSessionTitle } from "../session/cross-provider-resume.js";
import { buildChildStatus } from "./status.js";
import { terminalLocator } from "./terminal-backends/registry.js";

export interface SessionNode {
  lease_id: string;
  account_id: string;
  running: boolean;
  has_result: boolean;
  cli: string;
  /** Something a child needs looking at, from the orchestration health checks. */
  warning: string | null;
  unread: number;
  title: string | null;
  where: string | null;
  directory: string;
  started_at_ms: number;
  is_current: boolean;
  children: SessionNode[];
}

/** Every folder claude keeps transcripts in, the user's own and each profile's. */
function claudeProjectDirs(paths: HungryPaths): string[] {
  const profiles = existsSync(paths.profilesDir) ? readdirSync(paths.profilesDir) : [];
  const roots = [join(homedir(), ".claude"), ...profiles.map((name) => join(paths.profilesDir, name))];
  return roots
    .map((root) => join(root, "projects"))
    .flatMap((dir) => (existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : []));
}

/** The name claude shows for a session: the user's, else the generated one. */
function claudeSessionTitle(sessionId: string, projectDirs: string[]): string | null {
  const file = projectDirs.map((dir) => join(dir, `${sessionId}.jsonl`)).find((path) => existsSync(path));
  return file ? readClaudeSessionTitle(file) : null;
}

/** What a session is called now, without asking its harness to export it. */
export function leaseName(lease: LeaseRecord, paths: HungryPaths, projectDirs = () => claudeProjectDirs(paths)): string | null {
  const shown =
    lease.cli === "claude" && lease.harness_session_id
      ? claudeSessionTitle(lease.harness_session_id, projectDirs())
      : null;
  return preferredName(lease.cli, shown, lease.session_name);
}

/** Where a session is when no terminal backend can say: its tty, or headless. */
function terminalOf(sessionPid: number): string | null {
  const tty = (spawnSync("ps", ["-o", "tty=", "-p", String(sessionPid)], { encoding: "utf8" }).stdout ?? "").trim();
  if (!tty) return null;
  return /^\?+$/.test(tty) ? "headless" : tty;
}

/** Every session as a tree, running or not, newest first. */
export function buildSessionTree(
  store: FsStateStore,
  paths: HungryPaths,
  env: NodeJS.ProcessEnv = process.env,
): SessionNode[] {
  const leases = store
    .listAllLeases()
    .sort((a, b) => b.started_at_ms - a.started_at_ms);
  const agents = openAgentsStore(paths);
  try {
    let projectDirs: string[] | null = null;
    const locate = terminalLocator(env);
    const toNode = (lease: LeaseRecord): SessionNode => {
      const pid = lease.state === "EXITED" ? undefined : livePid(lease);
      const where = pid ? (locate(lease, pid) ?? terminalOf(pid)) : null;
      const health = lease.parent_lease_id
        ? buildChildStatus({
            lease,
            agents,
            paths,
            root_lease_id:
              resolveRootLeaseId(store, lease.lease_id) ?? lease.lease_id,
            parent_lease_id_for_unread: lease.parent_lease_id,
          })
        : null;
      return {
        lease_id: lease.lease_id,
        account_id: lease.account_id,
        running: pid !== undefined,
        has_result: agents.hasResultForChild(lease.lease_id),
        cli: lease.cli,
        warning:
          health && health.suspicion !== "ok" ? health.suspicion_detail : null,
        unread: health?.unread_to_child ?? 0,
        title: leaseName(lease, paths, () => (projectDirs ??= claudeProjectDirs(paths))),
        where,
        directory: lease.worktree_path,
        started_at_ms: lease.started_at_ms,
        is_current: lease.lease_id === env["HUNGRY_AGENTS_LEASE_ID"],
        children: [],
      };
    };
    const nodes = new Map(leases.map((l) => [l.lease_id, toNode(l)]));
    const roots: SessionNode[] = [];
    for (const lease of leases) {
      const node = nodes.get(lease.lease_id)!;
      const parent = lease.parent_lease_id
        ? nodes.get(lease.parent_lease_id)
        : undefined;
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
    return roots;
  } finally {
    agents.close();
  }
}
