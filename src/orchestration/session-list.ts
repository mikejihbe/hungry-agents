import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import { isProcessAlive } from "../state/processes.js";
import type { LeaseRecord } from "../types.js";
import { openAgentsStore } from "./db.js";
import { preferredName } from "../harness/session-name.js";
import { resolveRootLeaseId } from "./root-lease.js";
import { readClaudeSessionTitle } from "../session/cross-provider-resume.js";
import { buildChildStatus } from "./status.js";
import {
  execRex,
  resolveRexBinary,
  rexServerTarget,
} from "./terminal-backends/rex-cli.js";
import { UNNAMED_REX_WINDOW } from "./terminal-backends/rex.js";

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
export function leaseName(lease: LeaseRecord, paths: HungryPaths, projectDirs = claudeProjectDirs(paths)): string | null {
  const shown =
    lease.cli === "claude" && lease.harness_session_id
      ? claudeSessionTitle(lease.harness_session_id, projectDirs)
      : null;
  return preferredName(lease.cli, shown, lease.session_name);
}

function ps(args: string[]): string {
  return spawnSync("ps", args, { encoding: "utf8" }).stdout ?? "";
}

/** The agent processes under a session process (which renames itself and hides its own env). */
function agentPids(sessionPid: number): string[] {
  return ps(["-axo", "pid=,ppid="])
    .split("\n")
    .map((row) => row.trim().split(/\s+/))
    .filter(([, ppid]) => Number(ppid) === sessionPid)
    .map(([pid]) => pid!);
}

/** Sessions started before the block was recorded still carry it in their env. */
function blockFromProcess(sessionPid: number): string | null {
  for (const pid of agentPids(sessionPid)) {
    const env = ps(["eww", "-p", pid, "-o", "command="]);
    const block = env.match(/\sREX_BLOCK=(\S+)/)?.[1];
    if (block) return block;
  }
  return null;
}

/** Where a session is when no terminal backend can say: its tty, or headless. */
function terminalOf(sessionPid: number): string | null {
  const tty = ps(["-o", "tty=", "-p", String(sessionPid)]).trim();
  if (!tty) return null;
  return /^\?+$/.test(tty) ? "headless" : tty;
}

interface RexWindow {
  label: string;
  layers?: { blocks?: { block_id: string }[] }[];
}

/** block id → "<rex session> › window <position> <name>" */
function rexLocations(env: NodeJS.ProcessEnv = process.env): Map<string, string> {
  const out = new Map<string, string>();
  const json = (args: string[]): unknown => {
    // Looking at sessions must never start a Rex server.
    const res = execRex(
      [...rexServerTarget(env), ...args, "--json", "--autostart=false"],
      { env },
    );
    if (res.status !== 0) return null;
    try {
      return JSON.parse(res.stdout);
    } catch {
      return null;
    }
  };
  const listed = json(["session", "ls"]) as { sessions?: { session_id: string; label: string }[] } | null;
  for (const session of listed?.sessions ?? []) {
    const windows =
      (json(["window", "ls", "-s", session.session_id]) as { windows?: RexWindow[] } | null)?.windows ?? [];
    windows.forEach((window, index) => {
      // Unnamed windows get a meaningless id-based label.
      const name = UNNAMED_REX_WINDOW.test(window.label)
        ? ""
        : ` "${String(window.label).replace(/^[\s\u2800]+/, "")}"`;
      for (const layer of window.layers ?? []) {
        for (const block of layer.blocks ?? []) {
          out.set(
            block.block_id,
            `${session.label} › window ${index + 1}${name}`,
          );
        }
      }
    });
  }
  return out;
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
    let locations: Map<string, string> | null = null;
    let projectDirs: string[] | null = null;
    const hasRex = resolveRexBinary(env) !== null;
    const toNode = (lease: LeaseRecord): SessionNode => {
      const running = lease.state !== "EXITED" && isProcessAlive(lease.pid);
      let where: string | null = null;
      if (running) {
        const block = hasRex
          ? (lease.rex_block ?? blockFromProcess(lease.pid))
          : null;
        if (block) {
          locations ??= rexLocations(env);
          where = locations.get(block) ?? null;
        }
        where ??= terminalOf(lease.pid);
      }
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
        running,
        has_result: agents.hasResultForChild(lease.lease_id),
        cli: lease.cli,
        warning:
          health && health.suspicion !== "ok" ? health.suspicion_detail : null,
        unread: health?.unread_to_child ?? 0,
        title: leaseName(lease, paths, (projectDirs ??= claudeProjectDirs(paths))),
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
