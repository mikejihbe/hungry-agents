import { modelAccessOverride } from "../collectors/claude-model-access.js";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "../config/schema.js";
import { waitInstruction } from "../hooks/mail-watch.js";
import type { HungryPaths } from "../paths.js";
import { prepareSessionLaunch, sessionPromptArgs } from "../session/launch-request.js";
import { routeWorkForTier, waitForLeaseOutFile } from "../session/routed-launcher.js";
import { resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import { FsStateStore } from "../state/fs-store.js";
import type { CandidateEvaluation, CapabilityTier, HarnessId } from "../types.js";
import { type AgentsStore, tailLogPath, withAgentsStore } from "./db.js";
import { lineage, resolveRootLeaseId } from "./root-lease.js";
import { ensureSupervisor, supervisorSpawnPty } from "./supervisor.js";
import { resolveSpawnTerminalBackend, resolveTerminalBackend } from "./terminal-backends/registry.js";
import { abandonRexChild, spawnChildInRex } from "./terminal-backends/rex.js";
import { parseHandle, type TerminalSpawnHandle } from "./terminal-backends/types.js";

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

/** Indented leftnav title that makes child windows read as a tree. */
export function childWindowLabel(
  store: FsStateStore,
  parentLeaseId: string,
  seq: number,
  child: { cli: string; account_id: string },
  name?: string,
): string {
  // Rex strips leading spaces, even non-breaking ones; a blank braille cell stays.
  const indent = "\u2800\u2800".repeat(Math.max(0, lineage(store, parentLeaseId).length - 1));
  return `${indent}↳ #${seq} ${name?.trim() || `${child.cli} (${child.account_id})`}`;
}

/**
 * Windows a new child could go after: its siblings', newest first so that they
 * stay in order beneath their parent, then the parent's own.
 */
export function collectRexAnchorWindows(agents: AgentsStore, rootLeaseId: string, parentLeaseId: string): string[] {
  const inRex = agents.listSpawnsForRoot(rootLeaseId).filter((row) => row.terminal_backend === "rex");
  return [
    ...inRex.filter((row) => row.parent_lease_id === parentLeaseId).reverse(),
    ...inRex.filter((row) => row.child_lease_id === parentLeaseId),
  ].flatMap((row) => parseHandle(row.backend_handle_json).window_id ?? []);
}

function isInteractive(opts: SpawnOptions, backend: string, prompt: string): boolean {
  if (opts.headless || opts.interactive === false) return false;
  if (opts.interactive) return true;
  // Raw harness args speak for themselves; otherwise a terminal is there to be used.
  const hasTerminal = backend === "rex" || backend === "internal";
  return (hasTerminal && !opts.extraArgs?.length) || !prompt.trim();
}

/** A child about to be started: what was asked for, and what we chose for it. */
interface SpawnPlan {
  opts: SpawnOptions;
  paths: HungryPaths;
  store: FsStateStore;
  parentLeaseId: string;
  rootLeaseId: string;
  spawnId: string;
  backendId: string;
  detached: boolean;
  chosen: CandidateEvaluation;
  interactive: boolean;
  node: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  leaseOutFile: string;
}

/** What starting a child told us; each terminal backend knows different things. */
interface StartedChild {
  pid: number | null;
  handle?: TerminalSpawnHandle;
  tailPath?: string;
  failed?: boolean;
}

function startInRex({ opts, paths, store, parentLeaseId, rootLeaseId, chosen, ...plan }: SpawnPlan): StartedChild {
  const [seq, anchors] = withAgentsStore(paths, (agents) => [
    agents.nextSpawnSeq(rootLeaseId),
    collectRexAnchorWindows(agents, rootLeaseId, parentLeaseId),
  ]);
  const handle = spawnChildInRex(paths, {
    argv: [plan.node, ...plan.argv],
    env: plan.env,
    cwd: process.cwd(),
    label: opts.label?.trim() || `ha-${chosen.cli}-${seq}-${rootLeaseId.slice(0, 6)}`,
    // A caller's label names the child; the tree prefix stays either way.
    windowLabel: childWindowLabel(store, parentLeaseId, seq, chosen, opts.label),
    candidateAfterWindowIds: anchors,
    focus: opts.focus,
    keepOpen: !plan.interactive,
  });
  return { pid: null, handle: { ...handle, mode: "rex-block" } };
}

async function startUnderSupervisor({ paths, rootLeaseId, node, argv, env, leaseOutFile }: SpawnPlan): Promise<StartedChild> {
  const request = { argv: [node, ...argv], env, cwd: process.cwd(), leaseOutFile };
  const pid = await supervisorSpawnPty(paths, rootLeaseId, request);
  return { pid, handle: { child_pid: pid, mode: "supervised-pty" } };
}

function startInShell({ node, argv, env, interactive }: SpawnPlan): StartedChild {
  // `codex exec` waits for an open stdin to close, and an MCP server's never does.
  const { pid, status } = spawnSync(node, argv, { stdio: [interactive ? "inherit" : "ignore", "inherit", "inherit"], env });
  return { pid: pid ?? null, failed: status !== 0 };
}

function startDetached({ paths, rootLeaseId, spawnId, node, argv, env }: SpawnPlan): StartedChild {
  const tailPath = tailLogPath(paths, rootLeaseId, spawnId);
  mkdirSync(dirname(tailPath), { recursive: true });
  const log = openSync(tailPath, "a");
  try {
    const child = spawn(node, argv, { detached: true, stdio: ["ignore", log, log], env });
    child.unref();
    return { pid: child.pid ?? null, tailPath };
  } finally {
    closeSync(log);
  }
}

/**
 * A child that never reported in has no lease, so nothing could list or close
 * it later. Stop it now.
 */
function abandon(backendId: string, started: StartedChild): string {
  if (backendId === "rex") return abandonRexChild(started.handle ?? {});
  try {
    if (started.pid) process.kill(started.pid, "SIGTERM");
  } catch {
    // already gone
  }
  return "";
}

/** The backend a child will run in, checked and ready to start one. */
async function prepareBackend(
  opts: SpawnOptions,
  paths: HungryPaths,
  rootLeaseId: string,
): Promise<{ backendId: string; detached: boolean }> {
  const backendId = resolveSpawnTerminalBackend(opts.terminal_backend);
  const wasAskedFor = opts.terminal_backend?.trim() || process.env["HUNGRY_AGENTS_TERMINAL_BACKEND"]?.trim();
  if (backendId === "rex" && !wasAskedFor && !process.env["HUNGRY_AGENTS_QUIET"]) {
    process.stderr.write("[hungry-agents] Spawn terminal backend: rex (inferred from REX_BLOCK)\n");
  }
  if (backendId === "rex" && opts.detach === false) {
    throw new Error('terminal backend "rex" cannot be used with --detach=false');
  }
  const detached = opts.detach === true || backendId === "rex";
  if (backendId === "internal") {
    if (!detached) {
      throw new Error('terminal backend "internal" requires --detach (supervisor owns the child PTY)');
    }
    await ensureSupervisor(paths, rootLeaseId, resolveDistBundlePaths());
    return { backendId, detached };
  }
  const backend = resolveTerminalBackend(backendId);
  if (!backend.available(paths)) {
    throw new Error(`Terminal backend "${backendId}" is not available (${backend.label})`);
  }
  return { backendId, detached };
}

function startChild(plan: SpawnPlan): StartedChild | Promise<StartedChild> {
  if (plan.backendId === "rex") return startInRex(plan);
  if (plan.backendId === "internal") return startUnderSupervisor(plan);
  return plan.detached ? startDetached(plan) : startInShell(plan);
}

/** Waits for the child to report its lease, and stops one that does not. */
async function awaitLease(plan: SpawnPlan, started: StartedChild): Promise<string> {
  const { opts, backendId, detached, leaseOutFile } = plan;
  const childLeaseId = await waitForLeaseOutFile(leaseOutFile, detached ? (opts.leaseTimeoutMs ?? 15_000) : 2_000);
  if (childLeaseId) return childLeaseId;
  if (!detached) throw new Error("Child exited without writing a lease id");
  const found = abandon(backendId, started);
  throw new Error(
    `Timed out waiting for the child's lease id, so it was stopped.${found ? `\n${found}` : ""}\n` +
      (backendId === "rex" ? "Retry, or use --terminal-backend hooks_only --headless --detach." : "Retry the spawn."),
  );
}

function recordSpawn(plan: SpawnPlan, started: StartedChild, childLeaseId: string): void {
  const { paths, rootLeaseId, parentLeaseId, spawnId, backendId } = plan;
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
      tail_log_path:
        backendId === "internal" ? tailLogPath(paths, rootLeaseId, childLeaseId) : (started.tailPath ?? null),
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
  const { backendId, detached } = await prepareBackend(opts, paths, rootLeaseId);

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
  const interactive = isInteractive(opts, backendId, task);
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
    opts,
    paths,
    store,
    parentLeaseId,
    rootLeaseId,
    spawnId: randomUUID(),
    backendId,
    detached,
    chosen,
    interactive,
    node: bundles.nodeExecPath,
    argv,
    env,
    leaseOutFile,
  };

  let started: StartedChild;
  let childLeaseId: string | null;
  try {
    started = await startChild(plan);
    childLeaseId = started.failed ? null : await awaitLease(plan, started);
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

  recordSpawn(plan, started, childLeaseId);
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
