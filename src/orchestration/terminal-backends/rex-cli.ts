import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { commandFor, findBinary } from "../../harness/find-binary.js";
import type { HungryPaths } from "../../paths.js";

export function resolveRexBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env["HUNGRY_AGENTS_REX_BIN"]?.trim();
  if (override) return existsSync(override) ? override : null;
  return findBinary("rex", env);
}

export function execRex(
  args: string[],
  { env = process.env }: { env?: NodeJS.ProcessEnv } = {},
): { stdout: string; stderr: string; status: number } {
  const binary = resolveRexBinary(env);
  if (!binary) return { stdout: "", stderr: "rex binary not found", status: 127 };
  const res = spawnSync(...commandFor(binary, args), { env, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  return {
    stdout: res.stdout ?? "",
    stderr: res.stderr || (res.error?.message ?? ""),
    status: res.status ?? 1,
  };
}

/**
 * Rex sets REX_BLOCK and REX_SERVER in every terminal block it owns
 * (see https://www.superlogical.com/rex/docs/automate/cli).
 */
export function isInsideRexTerminal(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const block = env["REX_BLOCK"]?.trim();
  const server = env["REX_SERVER"]?.trim();
  if (!block || !server) return false;
  return block.startsWith("block:") || block.length >= 4;
}

export interface RexWindow {
  window_id: string;
  label: string;
  layers?: { blocks?: { block_id: string }[] }[];
}

/** `rex ls -q` — quick reachability probe. */
export function rexServerReachable(env: NodeJS.ProcessEnv = process.env): boolean {
  return execRex(["ls", "-q"], { env }).status === 0;
}

/** The first of these that is an id, given as text or as `{ id }`. */
function firstId(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    const id = typeof candidate === "object" ? (candidate as { id?: unknown } | null)?.id : candidate;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return undefined;
}

/** Rex versions name the same ids differently, so take any of the shapes seen. */
export function parseRexCreationJson(
  stdout: string,
): { block_id: string; session_id?: string | undefined; window_id?: string | undefined } | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
  const blockIds = Array.isArray(raw["block_ids"]) ? raw["block_ids"] : [];
  const ownId = String(raw["id"]).startsWith("block:") ? raw["id"] : undefined;
  const block_id = firstId(blockIds[0], raw["block_id"], raw["block"], ownId);
  if (!block_id) return null;
  return {
    block_id,
    session_id: firstId(raw["session_id"], raw["session"]),
    window_id: firstId(raw["window_id"], raw["window"]),
  };
}

const REX_PASSTHROUGH_ENV_PREFIXES = [
  "HUNGRY_AGENTS_",
  "CLAUDE_",
  "GROK_",
  "OPENCODE_",
  "CURSOR_",
  "AGENT_",
  "AGY_",
  "GEMINI_",
  "ANTHROPIC_",
  "OPENAI_",
  "XDG_",
] as const;

const REX_PASSTHROUGH_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "SSH_AUTH_SOCK",
]);

/** Lightweight block->window listing in the target/current session (`rex block ls --json`). */
export function listRexSessionBlocks(
  env: NodeJS.ProcessEnv = process.env,
): Array<{ block_id: string; window_id?: string | undefined }> {
  const session = rexSessionTarget(env);
  const args = [...rexServerTarget(env), "block", "ls", ...(session ? ["-s", session] : []), "--json"];
  try {
    const { blocks } = JSON.parse(execRex(args, { env }).stdout) as { blocks?: unknown };
    if (!Array.isArray(blocks)) return [];
    return blocks.flatMap((block) => {
      const block_id = firstId(block?.block_id);
      return block_id ? [{ block_id, window_id: firstId(block.window_id) }] : [];
    });
  } catch {
    return [];
  }
}

/** The part of our environment a child in a new block needs. */
function rexChildEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    const allowed =
      REX_PASSTHROUGH_ENV_KEYS.has(key) ||
      REX_PASSTHROUGH_ENV_PREFIXES.some((p) => key.startsWith(p));
    if (allowed) out[key] = value;
  }
  return out;
}

/** Writes the child's environment where only this user can read it, for `rex-launch`. */
export function writeRexEnvFile(paths: HungryPaths, env: NodeJS.ProcessEnv): string {
  const dir = join(paths.stateDir, "rex-env");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(rexChildEnv(env)), { mode: 0o600, flag: "wx" });
  return file;
}

export function rexSessionTarget(env: NodeJS.ProcessEnv): string | undefined {
  return env["HUNGRY_AGENTS_REX_SESSION"]?.trim() || env["REX_SESSION"]?.trim() || undefined;
}

export function rexServerTarget(env: NodeJS.ProcessEnv): string[] {
  const server = env["HUNGRY_AGENTS_REX_SERVER"]?.trim() || env["REX_SERVER"]?.trim();
  return server ? ["-S", server] : [];
}
