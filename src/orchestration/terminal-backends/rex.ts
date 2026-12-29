import { rmSync } from "node:fs";
import type { HungryPaths } from "../../paths.js";
import { resolveDistBundlePaths } from "../../launch/harness-artifacts.js";
import {
  execRex,
  listRexSessionBlocks,
  parseRexCreationJson,
  rexServerReachable,
  rexServerTarget,
  rexSessionTarget,
  writeRexEnvFile,
} from "./rex-cli.js";
import type { TerminalBackend, TerminalSpawnHandle } from "./types.js";

/** The last `lines` of what the child's block shows, all of it for 0. */
export function readRexTail(handle: TerminalSpawnHandle, lines: number): string | null {
  if (!handle.block_id) return null;
  const res = execRex([...rexServerTarget(process.env), "capture", "-b", handle.block_id, "--trim"]);
  if (res.status !== 0 || !res.stdout.trim()) return null;
  const text = res.stdout.trimEnd();
  return lines > 0 ? text.split("\n").slice(-lines).join("\n") : text;
}

export const rexBackend: TerminalBackend = {
  id: "rex",
  label: "Rex terminal multiplexer",
  available: () => rexServerReachable(),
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
};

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
 * environment file it may not have read. Returns what could be learned first.
 */
export function abandonRexChild(handle: TerminalSpawnHandle): string {
  if (handle.env_file) rmSync(handle.env_file, { force: true });
  if (!handle.block_id) return "";
  const found = rexPostMortem(handle, handle.block_id);
  const closed = execRex([...rexServerTarget(process.env), "block", "close", handle.block_id]);
  const window = closed.status === 0 ? "" : `Could not close Rex block ${handle.block_id}: ${closed.stderr.trim()}`;
  return [found, window].filter(Boolean).join("\n");
}

/** Names a window and moves it after the first other candidate window. */
export function placeRexWindow(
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
export const UNNAMED_REX_WINDOW = /^Window [0-9a-f]{8}$/;

interface RexWindow {
  window_id: string;
  label: string;
  layers?: { blocks?: { block_id: string }[] }[];
}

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
export function nameRexWindow(env: NodeJS.ProcessEnv, name: string, previous: string | undefined): void {
  const block = env["REX_BLOCK"]?.trim();
  const window = block ? ownWindow(env, block) : undefined;
  if (!window) return;
  const tree = window.label.match(/^[\s\u2800]*↳ #\d+ /)?.[0];
  if (!tree && !UNNAMED_REX_WINDOW.test(window.label) && window.label !== previous) return;
  placeRexWindow(env, { windowId: window.window_id, label: `${tree ?? ""}${name}`, afterCandidates: [] });
}
