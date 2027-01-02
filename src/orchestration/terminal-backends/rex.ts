import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import type { HungryPaths } from "../../paths.js";
import { resolveDistBundlePaths } from "../../launch/harness-artifacts.js";
import type { FsStateStore } from "../../state/fs-store.js";
import { type AgentsStore, withAgentsStore } from "../db.js";
import { lineage } from "../root-lease.js";
import {
  execRex,
  isInsideRexTerminal,
  listRexSessionBlocks,
  parseRexCreationJson,
  resolveRexBinary,
  rexServerReachable,
  rexServerTarget,
  rexSessionTarget,
  writeRexEnvFile,
  type RexWindow,
} from "./rex-cli.js";
import { rexWindowTopic } from "./rex-tab-title.js";
import { notAvailable, parseHandle, type TerminalBackend, type TerminalSpawnHandle } from "./types.js";

/** The last `lines` of what the child's block shows, all of it for 0. */
function readRexTail(handle: TerminalSpawnHandle, lines: number): string | null {
  if (!handle.block_id) return null;
  const res = execRex([...rexServerTarget(process.env), "capture", "-b", handle.block_id, "--trim"]);
  if (res.status !== 0 || !res.stdout.trim()) return null;
  const text = res.stdout.trimEnd();
  return lines > 0 ? text.split("\n").slice(-lines).join("\n") : text;
}

export const rexBackend: TerminalBackend = {
  id: "rex",
  label: "Rex terminal multiplexer",
  hasTerminal: true,
  available: () => rexServerReachable(),
  async prepare(paths, _rootLeaseId, detach) {
    if (detach === false) throw new Error('terminal backend "rex" cannot be used with --detach=false');
    if (!this.available(paths)) throw notAvailable(this);
    return true;
  },
  start({ paths, store, parentLeaseId, rootLeaseId, chosen, label, taskPrompt, ...plan }) {
    const [seq, anchors] = withAgentsStore(paths, (agents) => [
      agents.nextSpawnSeq(rootLeaseId),
      collectRexAnchorWindows(agents, rootLeaseId, parentLeaseId),
    ]);
    const topic = rexWindowTopic(taskPrompt, label);
    const handle = spawnChildInRex(paths, {
      argv: [plan.node, ...plan.argv],
      env: plan.env,
      cwd: process.cwd(),
      label: label || `ha-${chosen.cli}-${seq}-${rootLeaseId.slice(0, 6)}`,
      windowLabel: childWindowLabel(store, parentLeaseId, chosen, topic),
      candidateAfterWindowIds: anchors,
      focus: plan.focus,
      keepOpen: !plan.interactive,
    });
    return { pid: null, handle: { ...handle, mode: "rex-block" } };
  },
  abandon: abandonRexChild,
  close({ block_id: block }) {
    if (!block) return undefined;
    const { status, stderr } = closeBlock(block);
    const closed = status === 0;
    return { closed, detail: closed ? "closed Rex block" : `rex block close: ${stderr.trim() || `exit ${status}`}` };
  },
  async deliverNudge(_paths, handle, input) {
    if (!handle.block_id) return { delivered: false, detail: "rex handle missing block_id" };
    const inBlock = ["-b", handle.block_id];
    const steps = [["send", ...inBlock, "--", input.body]];
    if (input.submit) steps.push(["send-key", ...inBlock, "enter"]);
    for (const step of steps) {
      const { status, stderr } = execRex([...rexServerTarget(process.env), ...step]);
      if (status !== 0) return { delivered: false, detail: stderr.trim() || `rex ${step[0]} exited ${status}` };
    }
    return { delivered: true, detail: input.submit ? "rex send + send-key enter" : "rex send" };
  },
  readTail: (_paths, handle, lines) => readRexTail(handle, lines),
  hostId: (env) => env["REX_BLOCK"]?.trim() || undefined,
  adopt(agents, { store, rootLeaseId, parentLeaseId, chosen }, env) {
    const block = this.hostId!(env);
    if (!block || !isInsideRexTerminal(env)) return undefined;
    const windowId = listRexSessionBlocks(env).find((b) => b.block_id === block)?.window_id;
    if (!windowId) return undefined;
    placeRexWindow(env, {
      windowId,
      label: childWindowLabel(store, parentLeaseId, chosen, null),
      afterCandidates: collectRexAnchorWindows(agents, rootLeaseId, parentLeaseId),
    });
    return { block_id: block, window_id: windowId, borrowed: true };
  },
  name: nameRexWindow,
  locator(env) {
    if (!resolveRexBinary(env)) return () => null;
    let locations: Map<string, string> | undefined;
    return (lease, pid) => {
      const block = lease.rex_block ?? blockFromProcess(pid);
      return block ? ((locations ??= rexLocations(env)).get(block) ?? null) : null;
    };
  },
};

const closeBlock = (block: string) => execRex([...rexServerTarget(process.env), "block", "close", block]);

/** Indented leftnav title that makes child windows read as a tree. */
export function childWindowLabel(
  store: FsStateStore,
  parentLeaseId: string,
  child: { cli: string; account_id: string },
  topic: string | null | undefined,
): string {
  // Rex strips leading spaces, even non-breaking ones; a blank braille cell stays.
  const indent = "\u2800\u2800".repeat(Math.max(0, lineage(store, parentLeaseId).length - 1));
  const title = topic?.trim() || child.cli;
  return `${indent}↳ ${title}`;
}

/**
 * Windows a new child could go after: its siblings', newest first so that they
 * stay in order beneath their parent, then the parent's own.
 */
function collectRexAnchorWindows(agents: AgentsStore, rootLeaseId: string, parentLeaseId: string): string[] {
  const inRex = agents.listSpawnsForRoot(rootLeaseId).filter((row) => row.terminal_backend === "rex");
  return [
    ...inRex.filter((row) => row.parent_lease_id === parentLeaseId).reverse(),
    ...inRex.filter((row) => row.child_lease_id === parentLeaseId),
  ].flatMap((row) => parseHandle(row.backend_handle_json).window_id ?? []);
}

function envFlag(raw: string | undefined): boolean | undefined {
  const value = raw?.trim().toLowerCase() ?? "";
  if (["1", "true", "yes"].includes(value)) return true;
  if (["0", "false", "no"].includes(value)) return false;
  return undefined;
}

/** The first of these windows that is still there, else the one we run in. */
function findAnchorWindow(env: NodeJS.ProcessEnv, windowIds: string[]): string | undefined {
  const blocks = listRexSessionBlocks(env);
  const live = windowIds.find((id) => blocks.some((b) => b.window_id === id));
  return live ?? blocks.find((b) => b.block_id === env["REX_BLOCK"]?.trim())?.window_id;
}

/**
 * Start a child under a new Rex terminal window/block (`rex run --json`),
 * name its leftnav entry clearly, and position it right beneath its parent/sibling window.
 */
export function spawnChildInRex(
  paths: HungryPaths,
  input: {
    argv: string[];
    env: NodeJS.ProcessEnv;
    cwd: string;
    label: string;
    /** Window label shown in the leftnav sidebar. */
    windowLabel?: string;
    /** Windows to place the new one after; the first live one wins, then the parent's. */
    candidateAfterWindowIds?: string[];
    /** Show the new window (default true; HUNGRY_AGENTS_REX_FOCUS overrides the default). */
    focus?: boolean | undefined;
    /** Keep the pane open after the command exits (HUNGRY_AGENTS_REX_KEEP_OPEN overrides the default). */
    keepOpen?: boolean;
  },
): TerminalSpawnHandle {
  const { env, label } = input;
  if (!rexServerReachable(env)) {
    throw new Error(
      "Rex is not available (install Rex and ensure `rex ls` succeeds, or set HUNGRY_AGENTS_REX_BIN)",
    );
  }
  const session = rexSessionTarget(env);
  const windowLabel = input.windowLabel?.trimEnd() || label;
  const focus = input.focus ?? envFlag(env["HUNGRY_AGENTS_REX_FOCUS"]) ?? true;
  const keepOpen = input.keepOpen ?? envFlag(env["HUNGRY_AGENTS_REX_KEEP_OPEN"]) ?? false;

  // Look before spawning, while the parent's block is easy to tell from the new one.
  const anchor = findAnchorWindow(env, input.candidateAfterWindowIds ?? []);

  const envFile = writeRexEnvFile(paths, env);
  const { nodeExecPath, rexLaunchMjs } = resolveDistBundlePaths();
  const res = execRex(
    [
      ...rexServerTarget(env),
      "run",
      "--json",
      ...(keepOpen ? ["--keep-open"] : []),
      `--focus=${focus}`,
      "--shell=none",
      "-c",
      input.cwd,
      ...(session ? ["-s", session] : []),
      "--label",
      label,
      "--",
      nodeExecPath,
      rexLaunchMjs,
      envFile,
      ...input.argv,
    ],
    { env },
  );
  const created = parseRexCreationJson(res.stdout);
  if (res.status !== 0 || !created) {
    rmSync(envFile, { force: true });
    throw new Error(res.stderr.trim() || res.stdout.trim() || `rex run failed (status ${res.status})`);
  }
  if (created.window_id) {
    placeRexWindow(env, {
      windowId: created.window_id,
      label: windowLabel,
      afterCandidates: anchor ? [anchor] : [],
    });
  }
  return {
    block_id: created.block_id,
    session_id: created.session_id ?? null,
    window_id: created.window_id ?? null,
    label,
    window_label: windowLabel,
    env_file: envFile,
  };
}

/** What Rex saw happen to a block's command, then whatever it printed. */
function rexPostMortem(handle: TerminalSpawnHandle, blockId: string): string {
  const res = execRex([...rexServerTarget(process.env), "block", "call", "process", "-b", blockId]);
  let exit = "";
  try {
    const last = (JSON.parse(res.stdout) as { last_exit?: { exit_code?: number; error?: string } | null }).last_exit;
    if (last) exit = `its command ended: ${last.error || `exit ${last.exit_code}`}`;
  } catch {
    // Not every Rex answers this; the screen may still say.
  }
  const screen = readRexTail(handle, 10) ?? "";
  return [exit, screen].filter(Boolean).join("\n");
}

/**
 * Closes the block of a child that never reported in, and removes the
 * environment file it may not have read. Returns what could be learned first, and advice.
 */
function abandonRexChild(handle: TerminalSpawnHandle): string {
  if (handle.env_file) rmSync(handle.env_file, { force: true });
  const advice = "Retry, or use --terminal-backend hooks_only --headless --detach.";
  if (!handle.block_id) return advice;
  const found = rexPostMortem(handle, handle.block_id);
  const closed = closeBlock(handle.block_id);
  const window = closed.status === 0 ? "" : `Could not close Rex block ${handle.block_id}: ${closed.stderr.trim()}`;
  return [found, window, advice].filter(Boolean).join("\n");
}

/** Names a window and moves it after the first other candidate window. */
function placeRexWindow(
  env: NodeJS.ProcessEnv,
  input: { windowId: string; label: string; afterCandidates: string[] },
): void {
  const session = rexSessionTarget(env);
  const rexWindow = (verb: string, ...args: string[]) =>
    execRex(
      [...rexServerTarget(env), "window", verb, ...(session ? ["-s", session] : []), input.windowId, ...args],
      { env },
    );
  rexWindow("rename", input.label);
  const after = input.afterCandidates.find((id) => id !== input.windowId);
  if (after) rexWindow("move", "--after", after);
}

/** Rex's label for a window nobody has named. */
const UNNAMED_REX_WINDOW = /^Window [0-9a-f]{8}$/;

/** The window holding this block and nothing else; a split window is not one session's to name. */
function ownWindow(env: NodeJS.ProcessEnv, block: string): RexWindow | undefined {
  const session = rexSessionTarget(env);
  const args = ["window", "ls", ...(session ? ["-s", session] : []), "--json", "--autostart=false"];
  try {
    const { windows } = JSON.parse(execRex([...rexServerTarget(env), ...args], { env }).stdout) as {
      windows: RexWindow[];
    };
    return windows.find((window) => {
      const blocks = (window.layers ?? []).flatMap((layer) => layer.blocks ?? []);
      return blocks.length === 1 && blocks[0]!.block_id === block;
    });
  } catch {
    return undefined;
  }
}

/**
 * Shows a session's name on its window. Only a window that is unnamed, or that we
 * named (`previous`, or a child's tree label, whose prefix stays), is renamed.
 */
function nameRexWindow(env: NodeJS.ProcessEnv, name: string, previous: string | undefined): void {
  const block = env["REX_BLOCK"]?.trim();
  const window = block ? ownWindow(env, block) : undefined;
  if (!window) return;
  const tree = window.label.match(/^[\s\u2800]*↳(?: #\d+)? /)?.[0];
  if (!tree && !UNNAMED_REX_WINDOW.test(window.label) && window.label !== previous) return;
  placeRexWindow(env, { windowId: window.window_id, label: `${tree ?? ""}${name}`, afterCandidates: [] });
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

/** block id → "<rex session> › window <position> <name>" */
function rexLocations(env: NodeJS.ProcessEnv): Map<string, string> {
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
