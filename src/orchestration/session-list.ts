import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HungryPaths } from "../paths.js";
import { FsStateStore, isProcessAlive } from "../state/fs-store.js";
import { LeaseRecord } from "../types.js";
import { openAgentsStore } from "./db.js";
import {
  createStyler,
  renderCalloutLine,
  renderCommandHeader,
  Styler,
} from "../cli/terminal.js";
import { parseJsonLines } from "../session/jsonl.js";
import { resolveRootLeaseId } from "./root-lease.js";
import { buildChildStatus } from "./status.js";
import {
  execRex,
  resolveRexBinary,
  rexServerTarget,
} from "./terminal-backends/rex-cli.js";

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

/** The name claude shows for a session: the user's, else the generated one. */
function claudeSessionTitle(sessionId: string, paths: HungryPaths): string | null {
  const profiles = existsSync(paths.profilesDir) ? readdirSync(paths.profilesDir) : [];
  const roots = [join(homedir(), ".claude"), ...profiles.map((name) => join(paths.profilesDir, name))];
  const file = roots
    .map((root) => join(root, "projects"))
    .flatMap((dir) => (existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name, `${sessionId}.jsonl`)) : []))
    .find((path) => existsSync(path));
  if (!file) return null;
  const titleLines = readFileSync(file, "utf8").split("\n").filter((line) => line.includes('-title"'));
  const titles = parseJsonLines(titleLines.join("\n")) as { aiTitle?: string; customTitle?: string }[];
  return titles.findLast((t) => t.customTitle)?.customTitle ?? titles.findLast((t) => t.aiTitle)?.aiTitle ?? null;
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
function rexLocations(
  paths: HungryPaths,
  env: NodeJS.ProcessEnv = process.env,
): Map<string, string> {
  const out = new Map<string, string>();
  const json = (args: string[]): unknown => {
    // Looking at sessions must never start a Rex server.
    const res = execRex(
      paths,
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
      const name = /^Window [0-9a-f]{8}$/.test(window.label)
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
    const hasRex = resolveRexBinary(env) !== null;
    const toNode = (lease: LeaseRecord): SessionNode => {
      const running = lease.state !== "EXITED" && isProcessAlive(lease.pid);
      let where: string | null = null;
      if (running) {
        const block = hasRex
          ? (lease.rex_block ?? blockFromProcess(lease.pid))
          : null;
        if (block) {
          locations ??= rexLocations(paths, env);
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
        title: lease.harness_session_id
          ? claudeSessionTitle(lease.harness_session_id, paths)
          : null,
        where,
        directory: lease.worktree_path,
        started_at_ms: lease.started_at_ms,
        is_current: lease.lease_id === env.HUNGRY_AGENTS_LEASE_ID,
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

function age(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

function badge(node: SessionNode, s: Styler): [string, string] {
  if (!node.running) return [s.dim("○"), s.dim("DONE    ")];
  return node.has_result
    ? [s.brightYellow("◐"), s.boldBrightYellow("REPORTED")]
    : [s.brightGreen("●"), s.boldBrightGreen("RUNNING ")];
}

export function formatSessionTree(
  roots: SessionNode[],
  opts: {
    showDone?: boolean;
    now?: number;
    color?: boolean;
    columns?: number;
  } = {},
): string {
  const now = opts.now ?? Date.now();
  const s = createStyler(opts.color ?? false);
  const columns = Math.max(60, Math.min(opts.columns ?? 100, 108));
  let running = 0;
  let finished = 0;
  let hidden = 0;
  const tally = (node: SessionNode): void => {
    if (node.running) running++;
    else finished++;
    node.children.forEach(tally);
  };
  roots.forEach(tally);
  const count = (node: SessionNode): number =>
    1 + node.children.reduce((sum, child) => sum + count(child), 0);
  const visible = (node: SessionNode): boolean =>
    Boolean(opts.showDone) || node.running || node.children.some(visible);

  const body: string[] = [];
  const walk = (node: SessionNode, depth: number): void => {
    if (!visible(node)) {
      hidden += count(node);
      return;
    }
    if (depth === 0) body.push("");
    const indent = depth ? `${"  ".repeat(depth - 1)}${s.dim("↳")} ` : "";
    const pad = "  ".repeat(depth);
    const [icon, label] = badge(node, s);
    const account = node.account_id.padEnd(16);
    const room = Math.max(
      20,
      columns - (pad.length + 22 + account.length + 4),
    );
    let title = node.title ?? `(untitled ${node.cli} session)`;
    if (title.length > room) title = `${title.slice(0, room - 1)}…`;
    body.push(
      `${indent}${icon} ${s.boldCyan(node.lease_id.slice(0, 8))}  ${label}  ` +
        `${account}  ${node.running ? s.bold(title) : s.dim(title)}` +
        (node.is_current ? `  ${s.magenta("← you")}` : ""),
    );
    const meta = [
      node.where ? s.cyan(node.where) : null,
      s.dim(node.directory.replace(homedir(), "~")),
      s.dim(`started ${age(now - node.started_at_ms)} ago`),
      node.unread ? s.brightYellow(`${node.unread} unread`) : null,
    ].filter(Boolean);
    body.push(`${pad}    ${meta.join(s.dim(" · "))}`);
    if (node.warning) {
      body.push(renderCalloutLine(node.warning, "warn", s, `${pad}    `));
    }
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);

  const lines = renderCommandHeader({
    command: "agents status",
    summaryParts: [
      running ? s.boldBrightGreen(`${running} running`) : s.dim("0 running"),
      s.dim(`${finished} finished`),
    ],
    ruleWidth: Math.min(columns, 92),
    styler: s,
  });
  lines.push(...(body.length ? body : ["", "No running sessions."]));
  if (hidden > 0) {
    lines.push("", s.dim(`${hidden} finished hidden (--done shows them).`));
  }
  return lines.join("\n") + "\n";
}
