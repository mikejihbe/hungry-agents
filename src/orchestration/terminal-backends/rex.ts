import { HungryPaths, resolveHungryPaths } from "../../paths.js";
import {
  buildRexEnvFlags,
  execRex,
  parseRexCreationJson,
  rexServerReachable,
  rexServerTarget,
  rexSessionTarget,
} from "./rex-cli.js";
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
    const args = [
      ...server,
      "send",
      ...(input.submit ? ["--submit"] : []),
      "-b",
      block,
      input.body,
    ];
    const res = execRex(paths, args);
    if (res.status !== 0) {
      return {
        delivered: false,
        detail: res.stderr.trim() || `rex send exited ${res.status}`,
      };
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
 * Start a child under a new Rex terminal block (`rex run --json`).
 * Caller waits for lease id separately; block keeps running with `--keep-open`.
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

  const rexArgs = [
    ...server,
    "run",
    "--json",
    "--keep-open",
    "--focus=false",
    "--shell=none",
    "-c",
    input.cwd,
    ...(session ? ["-s", session] : []),
    "--label",
    label,
    ...buildRexEnvFlags(input.env),
    "--",
    ...input.argv,
  ];

  const res = execRex(paths, rexArgs, { env: input.env });
  const creation = parseRexCreationJson(res.stdout);
  if (res.status !== 0 || !creation) {
    const msg =
      res.stderr.trim() ||
      res.stdout.trim() ||
      `rex run failed (status ${res.status})`;
    throw new Error(msg);
  }

  const handle: TerminalSpawnHandle = {
    backend_id: "rex",
    handle_json: {
      block_id: creation.block_id,
      session_id: creation.session_id ?? null,
      window_id: creation.window_id ?? null,
      label,
    },
    tail_log_path: null,
  };

  return { handle, creation };
}