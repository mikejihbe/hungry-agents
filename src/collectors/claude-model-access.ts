import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { claudeConfigDir, accountEnv } from "../harness/account-home.js";
import { hasFlag } from "../harness/argv.js";
import { commandFor, findBinary } from "../harness/find-binary.js";
import { parseJsonLines } from "../jsonl.js";
import { resolveClaudeConfigDir } from "./claude-oauth-refresh.js";
import type { HungryPaths } from "../paths.js";
import { underSlowLock } from "../state/file-lock.js";
import { atomicWriteJson } from "../state/fs-store.js";
import type { AccountSpec, HarnessId } from "../types.js";

const PROBE_TIMEOUT_MS = 10_000;
const CACHE_MS = 4 * 60 * 60_000;
const RETRY_MS = 5 * 60_000;

/** Claude Code can return HTTP 429 for one model while the other models still work. */
export const requiresUsageCredits = (text: string): boolean =>
  /\b(credits_required|(?:model_)?requires[ _]usage[ _]credits)\b/i.test(text);

type Access = "allowed" | "credits_required" | "unknown";

/** The cached answer, or null when there is none or it has expired. */
function readAccess(file: string): Access | null {
  try {
    const entry = JSON.parse(readFileSync(file, "utf8")) as { status?: unknown; expiresAt?: unknown } | null;
    if (typeof entry?.expiresAt !== "number" || entry.expiresAt <= Date.now()) return null;
    const { status } = entry;
    if (status === "allowed" || status === "credits_required" || status === "unknown") return status;
  } catch {
    // A missing or damaged cache can be refreshed.
  }
  return null;
}

async function probe(account: AccountSpec, model: string, binary: string): Promise<Access> {
  const env: NodeJS.ProcessEnv = {
    ...accountEnv(account, { CLAUDE_CONFIG_DIR: claudeConfigDir(account), DISABLE_PROMPT_CACHING: "1" }),
  };
  delete env["CLAUDECODE"];
  delete env["HUNGRY_AGENTS_LEASE_ID"];
  const args = [
    "-p", "Reply OK.", "--model", model, "--effort", "low", "--output-format", "json",
    "--safe-mode", "--strict-mcp-config", "--tools", "", "--system-prompt", "Reply briefly.",
    "--no-session-persistence", "--max-budget-usd", "0.01",
  ];
  const run = promisify(execFile)(...commandFor(binary, args), { env, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL" });
  run.child.stdin?.end();
  const stdout = await run.then((result) => result.stdout, (err: { stdout?: string }) => err.stdout ?? "");
  const result = parseJsonLines(stdout).findLast((row) => row["type"] === "result");
  return result ? readProbeResult(result) : "unknown";
}

function readProbeResult(result: Record<string, unknown>): Access {
  if (result["is_error"] === false) return "allowed";
  // Claude Code can report a budget stop after the first request has already run.
  const cost = result["total_cost_usd"];
  if (result["subtype"] === "error_max_budget_usd" && typeof cost === "number" && cost > 0) return "allowed";
  if (result["is_error"] === true && result["api_error_status"] === 429) {
    const reason = [result["api_error_code"], result["api_error"]].join(" ");
    if (requiresUsageCredits(reason)) return "credits_required";
  }
  return "unknown";
}

function accessFile(account: AccountSpec, model: string | undefined, paths: HungryPaths): string | undefined {
  if (account.cli !== "claude" || hasFlag(account.extra_args, "--model", "-m")) return;
  if (!model || !/^(?:claude-)?fable(?:-|\[|$)/i.test(model)) return;
  const key = createHash("sha256").update(JSON.stringify([account.id, resolveClaudeConfigDir(account), model])).digest("hex");
  return join(paths.stateDir, "model-access", key + ".json");
}

export function cachedModelRefusal(account: AccountSpec, model: string | undefined, paths: HungryPaths): boolean {
  const file = accessFile(account, model, paths);
  return file !== undefined && readAccess(file) === "credits_required";
}

export async function refreshModelRefusal(account: AccountSpec, model: string | undefined, paths: HungryPaths): Promise<boolean> {
  if (!model) return false;
  const file = accessFile(account, model, paths);
  if (!file) return false;
  const cached = readAccess(file);
  if (cached) return cached === "credits_required";
  const binary = findBinary("claude");
  if (!binary) return false;
  return cachedAccess(account, model, binary, file).then((access) => access === "credits_required", () => false);
}

async function cachedAccess(account: AccountSpec, model: string, binary: string, file: string): Promise<Access> {
  mkdirSync(join(file, ".."), { recursive: true });
  // One launcher asks; the rest wait for its answer.
  const times = { staleMs: PROBE_TIMEOUT_MS + 2_000, waitMs: PROBE_TIMEOUT_MS + 3_000 };
  return readAccess(file) ?? underSlowLock(`${file}.lock`, times, async () => readAccess(file) ?? askAndRecord());

  async function askAndRecord(): Promise<Access> {
    const status = await probe(account, model, binary).catch((): Access => "unknown");
    try {
      atomicWriteJson(file, { status, expiresAt: Date.now() + (status === "unknown" ? RETRY_MS : CACHE_MS) });
    } catch {
      // A failed cache update does not make the answer unusable for this launch.
    }
    return status;
  }
}

/** Explicit model flags and help/version invocations go straight to the harness. */
export function modelAccessOverride(args: string[] = [], cli: true | HarnessId = true): true | HarnessId | undefined {
  return hasFlag(args, "--model", "-m", "--help", "-h", "--version", "-v") ? cli : undefined;
}
