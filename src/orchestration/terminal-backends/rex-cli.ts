import { execFileSync } from "node:child_process";
import { HungryPaths } from "../../paths.js";
import { resolveUpstreamBinary } from "../../shims/resolve-binary.js";

export function resolveRexBinary(
  paths: HungryPaths,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = env.HUNGRY_AGENTS_REX_BIN?.trim();
  if (override) return override;
  return resolveUpstreamBinary("rex", paths.shimsDir, env);
}

export interface RexExecResult {
  stdout: string;
  stderr: string;
  status: number;
}

export function execRex(
  paths: HungryPaths,
  args: string[],
  opts?: {
    env?: NodeJS.ProcessEnv;
    input?: string;
    maxBuffer?: number;
  },
): RexExecResult {
  const binary = resolveRexBinary(paths, opts?.env);
  if (!binary) {
    return { stdout: "", stderr: "rex binary not found", status: 127 };
  }
  try {
    const stdout = execFileSync(binary, args, {
      env: opts?.env ?? process.env,
      encoding: "utf8",
      input: opts?.input,
      maxBuffer: opts?.maxBuffer ?? 4 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { stdout: String(stdout), stderr: "", status: 0 };
  } catch (err) {
    const e = err as {
      status?: number;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    return {
      stdout: e.stdout ? String(e.stdout) : "",
      stderr: e.stderr ? String(e.stderr) : (e.message ?? ""),
      status: typeof e.status === "number" ? e.status : 1,
    };
  }
}

/**
 * Rex sets REX_BLOCK and REX_SERVER in every terminal block it owns
 * (see https://www.superlogical.com/rex/docs/automate/cli).
 */
export function isInsideRexTerminal(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const block = env.REX_BLOCK?.trim();
  const server = env.REX_SERVER?.trim();
  if (!block || !server) return false;
  return block.startsWith("block:") || block.length >= 4;
}

/** `rex ls -q` — quick reachability probe. */
export function rexServerReachable(
  paths: HungryPaths,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!resolveRexBinary(paths, env)) return false;
  const res = execRex(paths, ["ls", "-q"], { env });
  return res.status === 0;
}

export interface RexCreationResult {
  block_id: string;
  session_id?: string;
  window_id?: string;
  raw: Record<string, unknown>;
}

export function parseRexCreationJson(stdout: string): RexCreationResult | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    const blockIds = raw.block_ids;
    const firstBlockId = Array.isArray(blockIds) ? blockIds[0] : undefined;
    const blockFromArray =
      typeof firstBlockId === "string" && firstBlockId.trim()
        ? firstBlockId.trim()
        : null;
    const block =
      blockFromArray ||
      (typeof raw.block_id === "string" && raw.block_id) ||
      (typeof raw.block === "string" && raw.block) ||
      (raw.block &&
        typeof raw.block === "object" &&
        typeof (raw.block as { id?: string }).id === "string" &&
        (raw.block as { id: string }).id) ||
      (typeof raw.id === "string" && raw.id.startsWith("block:") && raw.id) ||
      null;
    if (!block) return null;
    const session_id =
      typeof raw.session_id === "string"
        ? raw.session_id
        : typeof raw.session === "string"
          ? raw.session
          : raw.session &&
              typeof raw.session === "object" &&
              typeof (raw.session as { id?: string }).id === "string"
            ? (raw.session as { id: string }).id
            : undefined;
    const window_id =
      typeof raw.window_id === "string"
        ? raw.window_id
        : raw.window &&
            typeof raw.window === "object" &&
            typeof (raw.window as { id?: string }).id === "string"
          ? (raw.window as { id: string }).id
          : undefined;
    return { block_id: block, session_id, window_id, raw };
  } catch {
    return null;
  }
}

const REX_PASSTHROUGH_ENV_PREFIXES = [
  "HUNGRY_AGENTS_",
  "CLAUDE_",
  "GROK_",
  "OPENCODE_",
  "CURSOR_",
  "AGY_",
  "GEMINI_",
  "XDG_",
] as const;

const REX_PASSTHROUGH_ENV_KEYS = new Set(["PATH", "HOME", "USER", "SHELL", "LANG"]);

export function buildRexEnvFlags(env: NodeJS.ProcessEnv): string[] {
  const flags: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    const allowed =
      REX_PASSTHROUGH_ENV_KEYS.has(key) ||
      REX_PASSTHROUGH_ENV_PREFIXES.some((p) => key.startsWith(p));
    if (!allowed) continue;
    flags.push("--env", `${key}=${value}`);
  }
  return flags;
}

export function rexSessionTarget(env: NodeJS.ProcessEnv): string | undefined {
  const s =
    env.HUNGRY_AGENTS_REX_SESSION?.trim() ||
    env.REX_SESSION?.trim() ||
    undefined;
  return s || undefined;
}

export function rexServerTarget(env: NodeJS.ProcessEnv): string[] {
  const server =
    env.HUNGRY_AGENTS_REX_SERVER?.trim() ||
    env.REX_SERVER?.trim() ||
    undefined;
  return server ? ["-S", server] : [];
}