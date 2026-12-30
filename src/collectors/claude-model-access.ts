import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { withCurrentModel } from "../config/models.js";
import { claudeConfigDir, unsignedEnv } from "../harness/account-home.js";
import { hasFlag } from "../harness/argv.js";
import { commandFor } from "../harness/find-binary.js";
import { parseJsonLines } from "../jsonl.js";
import type { HungryPaths } from "../paths.js";
import { underLock } from "../state/file-lock.js";
import { atomicWriteJson } from "../state/fs-store.js";
import { type AccountSpec, CAPABILITY_TIERS, type CapabilityTier, type ModelTierSpec } from "../types.js";

const PROBE_TIMEOUT_MS = 10_000;
const CHECKING_MS = PROBE_TIMEOUT_MS + 2_000;
const CACHE_MS = 4 * 60 * 60_000;
const RETRY_MS = 5 * 60_000;

/** Claude Code can return HTTP 429 for one model while the other models still work. */
export const requiresUsageCredits = (text: string): boolean =>
  /\b(credits_required|(?:model_)?requires[ _]usage[ _]credits)\b/i.test(text);

type Access = "allowed" | "credits_required" | "unknown";
type AccessEntry = { status: Access | "checking"; expiresAt: number };

function readAccess(file: string): AccessEntry | null {
  try {
    const entry = JSON.parse(readFileSync(file, "utf8")) as Partial<AccessEntry> | null;
    if (typeof entry?.expiresAt !== "number" || entry.expiresAt <= Date.now()) return null;
    const { status, expiresAt } = entry;
    if (status === "allowed" || status === "credits_required" || status === "unknown" || status === "checking") {
      return { status, expiresAt };
    }
  } catch {
    // A missing or damaged cache can be refreshed.
  }
  return null;
}

async function probe(account: AccountSpec, model: string, binary: string): Promise<Access> {
  const env: NodeJS.ProcessEnv = {
    ...unsignedEnv(), ...account.env, CLAUDE_CONFIG_DIR: claudeConfigDir(account), DISABLE_PROMPT_CACHING: "1",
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

async function cachedAccess(account: AccountSpec, model: string, binary: string, paths: HungryPaths): Promise<Access> {
  const dir = join(paths.stateDir, "model-access");
  const key = createHash("sha256").update(JSON.stringify([account.id, resolve(claudeConfigDir(account)), model])).digest("hex");
  const file = join(dir, key + ".json");
  mkdirSync(dir, { recursive: true });
  for (;;) {
    const checking: AccessEntry = { status: "checking", expiresAt: Date.now() + CHECKING_MS };
    const entry = readAccess(file) ?? underLock(file, () => {
      const cached = readAccess(file);
      if (cached) return cached;
      atomicWriteJson(file, checking);
      return null;
    });
    if (!entry) return completeProbe(account, model, binary, file, checking);
    if (entry.status !== "checking") return entry.status;
    await delay(100);
  }
}

async function completeProbe(
  account: AccountSpec, model: string, binary: string, file: string, checking: AccessEntry,
): Promise<Access> {
  // The reservation expires if the launcher dies. The lock only covers file I/O.
  const status = await probe(account, model, binary).catch((): Access => "unknown");
  try {
    underLock(file, () => {
      if (readAccess(file)?.expiresAt !== checking.expiresAt) return;
      atomicWriteJson(file, { status, expiresAt: Date.now() + (status === "unknown" ? RETRY_MS : CACHE_MS) });
    });
  } catch {
    // A failed cache update does not make the answer unusable for this launch.
  }
  return status;
}

interface LaunchModel {
  tier: CapabilityTier;
  modelSpec: ModelTierSpec;
}

/** Picks the next configured tier on a definite credit refusal. Null means no lower tier has a model we can use. */
export async function claudeLaunchModel(
  { account, tier, modelSpec, binary, userArgv }: LaunchModel & { account: AccountSpec; binary: string; userArgv: string[] },
  paths: HungryPaths,
): Promise<LaunchModel | null> {
  const requested = { tier, modelSpec };
  if (account.cli !== "claude" || hasFlag([...account.extra_args, ...userArgv], "--model", "-m")) return requested;
  if (hasFlag(userArgv, "--help", "-h", "--version", "-v")) return requested;

  const blocked = (model: string | undefined) =>
    model && /^(?:claude-)?fable(?:-|\[|$)/i.test(model)
      ? cachedAccess(account, model, binary, paths).then((access) => access === "credits_required", () => false)
      : false;
  if (!(await blocked(modelSpec.model))) return requested;
  for (const lower of CAPABILITY_TIERS.slice(CAPABILITY_TIERS.indexOf(tier) + 1)) {
    const spec = account.models[lower];
    if (!spec) continue;
    const resolved = withCurrentModel(account, spec, paths);
    if (resolved.model && !(await blocked(resolved.model))) return { tier: lower, modelSpec: resolved };
  }
  return null;
}
