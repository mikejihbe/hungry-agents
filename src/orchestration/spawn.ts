import { modelAccessOverride } from "../collectors/claude-model-access.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadConfig } from "../config/schema.js";
import { waitInstruction } from "../hooks/mail-watch.js";
import type { HungryPaths } from "../paths.js";
import { prepareSessionLaunch, sessionPromptArgs } from "../session/launch-request.js";
import { routeWorkForTier, waitForLeaseOutFile } from "../session/routed-launcher.js";
import { resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import { FsStateStore } from "../state/fs-store.js";
import type { CapabilityTier, HarnessId } from "../types.js";
import { withAgentsStore } from "./db.js";
import { resolveRootLeaseId } from "./root-lease.js";
import { resolveSpawnTerminalBackend, resolveTerminalBackend } from "./terminal-backends/registry.js";
import type { SpawnPlan, StartedChild, TerminalBackend } from "./terminal-backends/types.js";

interface SpawnOptions {
  tier?: CapabilityTier;
  cli?: HarnessId | undefined;
  prompt?: string | undefined;
  specFile?: string | undefined;
  parent_lease_id?: string | undefined;
  terminal_backend?: string | undefined;
  detach?: boolean;
  /** Force interactive TUI mode (default true on rex/internal, false on hooks_only when prompt is set). */
  interactive?: boolean | undefined;
  /** Force non-interactive headless one-shot mode (`-p` / `run`). */
  headless?: boolean | undefined;
  /** Focus newly opened terminal window on backends that support it (Rex default: true). */
  focus?: boolean | undefined;
  /** Custom block/window label override. */
  label?: string | undefined;
  extraArgs?: string[];
  maxRollovers?: number;
  /** How long a background child has to report its lease id. Only tests shorten it. */
  leaseTimeoutMs?: number;
}

export interface SpawnResult {
  ok: boolean;
  child_lease_id: string | null;
  spawn_id: string | null;
  root_lease_id: string;
  parent_lease_id: string;
  account_id: string;
  cli: HarnessId;
  terminal_backend: string;
  detached: boolean;
  interactive?: boolean;
  pid: number | null;
  /** What a parent that no hook wakes has to run to hear back. */
  next_step?: string;
}

/**
 * Grok and Codex pre-approve `hungry-agents` only as a whole command. A child
 * that chains it to anything else is refused when headless, and never reports.
 */
export function childPrompt(cli: HarnessId, prompt: string): string {
  if ((cli !== "grok" && cli !== "codex") || !prompt.trim()) return prompt;
  return `${prompt}\n\nRun each \`hungry-agents\` command on its own, with nothing chained before or after it (no \`cd\`, \`echo\`, \`&&\`, \`;\` or pipes). Chained commands need an approval you may not get.`;
}

function isInteractive(opts: SpawnOptions, { hasTerminal }: TerminalBackend, prompt: string): boolean {
  if (opts.headless || opts.interactive === false) return false;
  if (opts.interactive) return true;
  // Raw harness args speak for themselves; otherwise a terminal is there to be used.
  return (hasTerminal === true && !opts.extraArgs?.length) || !prompt.trim();
}

/**
 * A child that never reported in has no lease, so nothing could list or close
 * it later. Stop it now, and say what to try next.
 */
function abandon(backend: TerminalBackend, { pid, handle }: StartedChild): string {
  try {
    if (pid) process.kill(pid, "SIGTERM");
  } catch {
    // already gone
  }
  return backend.abandon?.(handle ?? {}) ?? "Retry the spawn.";
}

/** Waits for the child to report its lease, and stops one that does not. */
async function awaitLease(
  backend: TerminalBackend,
  { detached, leaseOutFile }: SpawnPlan,
  started: StartedChild,
  timeoutMs = 15_000,
): Promise<string> {
  const childLeaseId = await waitForLeaseOutFile(leaseOutFile, detached ? timeoutMs : 2_000);
  if (childLeaseId) return childLeaseId;
  if (!detached) throw new Error("Child exited without writing a lease id");
  throw new Error(`Timed out waiting for the child's lease id, so it was stopped.\n${abandon(backend, started)}`);
}

function recordSpawn(backendId: string, plan: SpawnPlan, started: StartedChild, childLeaseId: string): void {
  const { paths, rootLeaseId, parentLeaseId, spawnId } = plan;
  withAgentsStore(paths, (agents) => {
    agents.upsertSpawn({
      spawn_id: spawnId,
      root_lease_id: rootLeaseId,
      parent_lease_id: parentLeaseId,
      child_lease_id: childLeaseId,
      spawn_seq: agents.nextSpawnSeq(rootLeaseId),
      terminal_backend: backendId,
      backend_handle_json: started.handle
        ? JSON.stringify({ ...started.handle, child_lease_id: childLeaseId })
        : null,
      tail_log_path: started.tailPath?.(childLeaseId) ?? null,
    });
  });
}

export async function runSpawn(opts: SpawnOptions, paths: HungryPaths): Promise<SpawnResult> {
  const store = new FsStateStore(paths);
  const config = loadConfig(paths);
  const tier = opts.tier ?? config.defaults.default_tier;
  const parentLeaseId = opts.parent_lease_id ?? process.env["HUNGRY_AGENTS_LEASE_ID"];
  if (!parentLeaseId) throw new Error("spawn requires HUNGRY_AGENTS_LEASE_ID on the parent or --parent-lease");
  const parentLease = store.getLease(parentLeaseId);
  if (!parentLease) throw new Error(`Parent lease "${parentLeaseId}" not found`);
  const rootLeaseId = resolveRootLeaseId(store, parentLeaseId) ?? parentLeaseId;
  const backendId = resolveSpawnTerminalBackend(opts.terminal_backend);
  const backend = resolveTerminalBackend(backendId);
  const detached = await backend.prepare(paths, rootLeaseId, opts.detach);

  const { chosen } = await routeWorkForTier(config, store, paths, {
    tier, cli: opts.cli, keepModel: modelAccessOverride(opts.extraArgs),
  });
  if (!chosen) {
    throw new Error(
      `No eligible account for tier "${tier}"${opts.cli ? ` cli=${opts.cli}` : ""}. Run hungry-agents status.`,
    );
  }
  const { cli, account_id } = chosen;
  const task = opts.specFile ? readFileSync(opts.specFile, "utf8") : (opts.prompt ?? "");
  const interactive = isInteractive(opts, backend, task);
  const args = sessionPromptArgs(cli, childPrompt(cli, task), { headless: !interactive, extraArgs: opts.extraArgs ?? [] });
  const bundles = resolveDistBundlePaths();
  const { argv, env, leaseOutFile, cleanup } = prepareSessionLaunch(bundles, {
    cli,
    accountId: account_id,
    tier,
    modelChoice: chosen,
    ...args,
    parentLeaseId,
    maxRollovers: opts.maxRollovers,
    sessionName: opts.label?.trim(),
  });
  const plan: SpawnPlan = {
    paths,
    store,
    parentLeaseId,
    rootLeaseId,
    spawnId: randomUUID(),
    detached,
    chosen,
    interactive,
    label: opts.label?.trim(),
    taskPrompt: task.trim() || undefined,
    focus: opts.focus,
    node: bundles.nodeExecPath,
    argv,
    env,
    leaseOutFile,
  };

  let started: StartedChild;
  let childLeaseId: string | null;
  try {
    started = await backend.start(plan);
    childLeaseId = started.failed ? null : await awaitLease(backend, plan, started, opts.leaseTimeoutMs);
  } finally {
    cleanup();
  }
  const result = {
    root_lease_id: rootLeaseId,
    parent_lease_id: parentLeaseId,
    account_id,
    cli,
    terminal_backend: backendId,
    detached,
    interactive,
    pid: started.pid,
  };
  if (!childLeaseId) return { ok: false, child_lease_id: null, spawn_id: null, ...result };

  recordSpawn(backendId, plan, started, childLeaseId);
  if (!process.env["HUNGRY_AGENTS_QUIET"]) {
    process.stderr.write(
      `[hungry-agents] Spawned child lease ${childLeaseId.slice(0, 8)}… ` +
        `(${account_id}, ${cli}, backend=${backendId}, mode=${interactive ? "interactive" : "headless"})\n`,
    );
  }
  return {
    ok: true,
    // Claude parents are woken by a hook; the others need a background command.
    ...(parentLease.cli === "claude" ? {} : { next_step: waitInstruction(parentLeaseId, parentLease.cli) }),
    child_lease_id: childLeaseId,
    spawn_id: plan.spawnId,
    ...result,
  };
}
