import { HungryPaths, resolveHungryPaths } from "../../paths.js";
import {
  execRex,
  listRexSessionBlocks,
  parseRexCreationJson,
  rexServerReachable,
  rexServerTarget,
  rexSessionTarget,
  writeRexEnvFile,
} from "./rex-cli.js";
import { rmSync } from "node:fs";
import { resolveDistBundlePaths } from "../../shims/harness-artifacts.js";
import {
  TerminalBackend,
  TerminalNudgeInput,
  TerminalNudgeResult,
  TerminalSpawnHandle,
} from "./types.js";

export interface RexSpawnInput {
  argv: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  label?: string;
  /** Explicit Rex window/tab label shown in the leftnav sidebar. */
  windowLabel?: string;
  /** Ordered candidate Rex window_ids to place this child window immediately after (first live one wins, then parent REX_BLOCK window). */
  afterWindowId?: string | null;
  candidateAfterWindowIds?: string[];
  /** Make the newly opened Rex window active/visible (default true; override with HUNGRY_AGENTS_REX_FOCUS=false). */
  focus?: boolean;
  /** Keep pane open after command exit (default false for interactive TUIs, true for headless runs). */
  keepOpen?: boolean;
}

export interface RexSpawnOutcome {
  handle: TerminalSpawnHandle;
  creation: ReturnType<typeof parseRexCreationJson>;
  detail?: string;
}

function blockFromHandle(handle: TerminalSpawnHandle): string | null {
  const id = handle.handle_json.block_id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function parseEnvBool(raw: string | undefined): boolean | undefined {
  if (!raw?.trim()) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  return undefined;
}

export const rexBackend: TerminalBackend = {
  id: "rex",
  label: "Rex terminal multiplexer",
  available(paths: HungryPaths) {
    return rexServerReachable(paths);
  },
  async deliverNudge(
    paths: HungryPaths,
    handle: TerminalSpawnHandle,
    input: TerminalNudgeInput,
  ): Promise<TerminalNudgeResult> {
    const block = blockFromHandle(handle);
    if (!block) {
      return { delivered: false, detail: "rex handle missing block_id" };
    }
    if (!rexServerReachable(paths)) {
      return { delivered: false, detail: "rex server not reachable" };
    }
    const server = rexServerTarget(process.env);
    const sendRes = execRex(paths, [
      ...server,
      "send",
      "-b",
      block,
      "--",
      input.body,
    ]);
    if (sendRes.status !== 0) {
      return {
        delivered: false,
        detail: sendRes.stderr.trim() || `rex send exited ${sendRes.status}`,
      };
    }
    if (input.submit) {
      const keyRes = execRex(paths, [
        ...server,
        "send-key",
        "-b",
        block,
        "enter",
      ]);
      if (keyRes.status !== 0) {
        return {
          delivered: false,
          detail:
            keyRes.stderr.trim() || `rex send-key exited ${keyRes.status}`,
        };
      }
      return { delivered: true, detail: "rex send + send-key enter" };
    }
    return { delivered: true, detail: "rex send" };
  },
  async readTail(
    handle: TerminalSpawnHandle,
    lines: number,
  ): Promise<{ text: string; source: string } | null> {
    const block = blockFromHandle(handle);
    if (!block) return null;
    const paths = resolveHungryPaths();
    const server = rexServerTarget(process.env);
    const res = execRex(paths, [
      ...server,
      "capture",
      "-b",
      block,
      "--trim",
    ]);
    if (res.status !== 0 || !res.stdout.trim()) return null;
    const text = res.stdout.trimEnd();
    const tail = lines > 0 ? text.split("\n").slice(-lines).join("\n") : text;
    return { text: tail, source: "rex capture" };
  },
};

/**
 * Start a child under a new Rex terminal window/block (`rex run --json`),
 * name its leftnav entry clearly, and position it right beneath its parent/sibling window.
 */
export function spawnChildInRex(
  paths: HungryPaths,
  input: RexSpawnInput,
): RexSpawnOutcome {
  if (!rexServerReachable(paths, input.env)) {
    throw new Error(
      "Rex is not available (install Rex and ensure `rex ls` succeeds, or set HUNGRY_AGENTS_REX_BIN)",
    );
  }

  const server = rexServerTarget(input.env);
  const session = rexSessionTarget(input.env);
  const label =
    input.label?.trim() ||
    `ha-child-${Math.random().toString(36).slice(2, 8)}`;
  // Leading spaces are the tree indent, so only the end is trimmed.
  const windowLabel = input.windowLabel?.trimEnd() || label;

  const envFocus = parseEnvBool(input.env.HUNGRY_AGENTS_REX_FOCUS);
  const focus = input.focus ?? envFocus ?? true;

  const envKeepOpen = parseEnvBool(input.env.HUNGRY_AGENTS_REX_KEEP_OPEN);
  const keepOpen = input.keepOpen ?? envKeepOpen ?? false;

  // Snapshot live session blocks before spawning so we can locate the parent/sibling window to place after.
  const preBlocks = listRexSessionBlocks(paths, input.env);
  const liveWindowIds = new Set(
    preBlocks.map((b) => b.window_id).filter((w): w is string => Boolean(w)),
  );
  const parentBlockId = input.env.REX_BLOCK?.trim();
  const parentWindowId = parentBlockId
    ? preBlocks.find((b) => b.block_id === parentBlockId)?.window_id ?? null
    : null;
  const candidates = [
    ...(input.afterWindowId ? [input.afterWindowId] : []),
    ...(input.candidateAfterWindowIds ?? []),
  ];
  const matchedCandidate =
    candidates.find((id) => Boolean(id) && liveWindowIds.has(id)) ?? null;
  const anchorWindowId = matchedCandidate ?? parentWindowId;

  const envFile = writeRexEnvFile(paths, input.env);
  const { nodeExecPath, rexLaunchMjs } = resolveDistBundlePaths();
  const rexArgs = [
    ...server,
    "run",
    "--json",
    ...(keepOpen ? ["--keep-open"] : []),
    `--focus=${focus ? "true" : "false"}`,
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
  ];

  const res = execRex(paths, rexArgs, { env: input.env });
  const creation = parseRexCreationJson(res.stdout);
  if (res.status !== 0 || !creation) {
    rmSync(envFile, { force: true });
    const msg =
      res.stderr.trim() ||
      res.stdout.trim() ||
      `rex run failed (status ${res.status})`;
    throw new Error(msg);
  }

  if (creation.window_id) {
    placeRexWindow(paths, input.env, {
      windowId: creation.window_id,
      label: windowLabel,
      afterCandidates: anchorWindowId ? [anchorWindowId] : [],
    });
  }

  const handle: TerminalSpawnHandle = {
    backend_id: "rex",
    handle_json: {
      block_id: creation.block_id,
      session_id: creation.session_id ?? null,
      window_id: creation.window_id ?? null,
      label,
      window_label: windowLabel,
    },
    tail_log_path: null,
  };

  return { handle, creation };
}
/** Names a window and moves it after the first other candidate window. */
export function placeRexWindow(
  paths: HungryPaths,
  env: NodeJS.ProcessEnv,
  input: { windowId: string; label: string; afterCandidates: string[] },
): void {
  const server = rexServerTarget(env);
  const session = rexSessionTarget(env);
  const inSession = session ? ["-s", session] : [];
  execRex(
    paths,
    [...server, "window", "rename", ...inSession, input.windowId, input.label],
    { env },
  );
  const after = input.afterCandidates.find((id) => id !== input.windowId);
  if (after) {
    execRex(
      paths,
      [
        ...server,
        "window",
        "move",
        ...inSession,
        input.windowId,
        "--after",
        after,
      ],
      { env },
    );
  }
}
