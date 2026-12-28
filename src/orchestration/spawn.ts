import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "../config/schema.js";
import { buildHeadlessArgs, buildInteractiveArgs } from "../harness/argv.js";
import { waitInstruction } from "../hooks/mail-watch.js";
import type { HungryPaths } from "../paths.js";
import {
  buildSessionLaunchEnv,
  buildSessionNodeArgv,
  newLeaseOutFilePath,
  routeWorkForTier,
  waitForLeaseOutFile,
} from "../session/routed-launcher.js";
import { resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import { FsStateStore } from "../state/fs-store.js";
import type { CapabilityTier, HarnessId } from "../types.js";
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
  /** How long a background child has to report its lease id. */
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

/** What starting a child told us; each terminal backend knows different things. */
interface StartedChild {
  pid: number | null;
  handle?: TerminalSpawnHandle;
  tailPath?: string;
  failed?: boolean;
}

function startInShell(node: string, argv: string[], env: NodeJS.ProcessEnv, interactive: boolean): StartedChild {
  // `codex exec` waits for an open stdin to close, and an MCP server's never does.
  const { pid, status } = spawnSync(node, argv, { stdio: [interactive ? "inherit" : "ignore", "inherit", "inherit"], env });
  return { pid: pid ?? null, failed: status !== 0 };
}

function startDetached(node: string, argv: string[], env: NodeJS.ProcessEnv, tailPath: string): StartedChild {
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
function abandon(paths: HungryPaths, backendId: string, started: StartedChild): string {
  if (backendId === "rex") return abandonRexChild(paths, started.handle ?? {});
  try {
    if (started.pid) process.kill(started.pid, "SIGTERM");
  } catch {
    // already gone
  }
  return "";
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
  const bundles = resolveDistBundlePaths();
  const quiet = Boolean(process.env["HUNGRY_AGENTS_QUIET"]);

  const backendId = resolveSpawnTerminalBackend(opts.terminal_backend);
  const wasAskedFor = opts.terminal_backend?.trim() || process.env["HUNGRY_AGENTS_TERMINAL_BACKEND"]?.trim();
  if (backendId === "rex" && !wasAskedFor && !quiet) {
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
    await ensureSupervisor(paths, rootLeaseId, bundles);
  } else {
    const backend = resolveTerminalBackend(backendId);
    if (!backend.available(paths)) {
      throw new Error(`Terminal backend "${backendId}" is not available (${backend.label})`);
    }
  }

  const { chosen } = await routeWorkForTier(config, store, paths, { tier, cli: opts.cli });
  if (!chosen) {
    throw new Error(
      `No eligible account for tier "${tier}"${opts.cli ? ` cli=${opts.cli}` : ""}. Run hungry-agents status.`,
    );
  }
  const { cli, account_id } = chosen;
  const task = opts.specFile ? readFileSync(opts.specFile, "utf8") : (opts.prompt ?? "");
  const interactive = isInteractive(opts, backendId, task);
  const prompt = childPrompt(cli, task);
  const cliArgs = interactive ? buildInteractiveArgs(cli, prompt, opts.extraArgs) : buildHeadlessArgs(cli, prompt, opts.extraArgs);
  const leaseOutFile = newLeaseOutFilePath("ha-spawn-lease");
  const env = buildSessionLaunchEnv({ cli, accountId: account_id, tier, cliArgs, parentLeaseId, leaseOutFile });
  const node = bundles.nodeExecPath;
  const sessionArgv = buildSessionNodeArgv(bundles, cli, cliArgs);
  const spawnId = randomUUID();

  const startInRex = (): StartedChild => {
    const [seq, anchors] = withAgentsStore(paths, (agents) => [
      agents.nextSpawnSeq(rootLeaseId),
      collectRexAnchorWindows(agents, rootLeaseId, parentLeaseId),
    ]);
    const handle = spawnChildInRex(paths, {
      argv: [node, ...sessionArgv],
      env,
      cwd: process.cwd(),
      label: opts.label?.trim() || `ha-${cli}-${seq}-${rootLeaseId.slice(0, 6)}`,
      // A caller's label names the child; the tree prefix stays either way.
      windowLabel: childWindowLabel(store, parentLeaseId, seq, chosen, opts.label),
      candidateAfterWindowIds: anchors,
      focus: opts.focus,
      keepOpen: !interactive,
    });
    return { pid: null, handle: { ...handle, mode: "rex-block" } };
  };
  const startUnderSupervisor = async (): Promise<StartedChild> => {
    const pid = await supervisorSpawnPty(paths, rootLeaseId, {
      argv: [node, ...sessionArgv],
      env,
      cwd: process.cwd(),
      leaseOutFile,
    });
    return { pid, handle: { child_pid: pid, mode: "supervised-pty" } };
  };

  let started: StartedChild;
  if (backendId === "rex") started = startInRex();
  else if (backendId === "internal") started = await startUnderSupervisor();
  else if (detached) started = startDetached(node, sessionArgv, env, tailLogPath(paths, rootLeaseId, spawnId));
  else started = startInShell(node, sessionArgv, env, interactive);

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
  if (started.failed) return { ok: false, child_lease_id: null, spawn_id: null, ...result };

  const childLeaseId = await waitForLeaseOutFile(leaseOutFile, detached ? (opts.leaseTimeoutMs ?? 15_000) : 2_000);
  if (!childLeaseId) {
    if (!detached) throw new Error("Child exited without writing a lease id");
    const found = abandon(paths, backendId, started);
    throw new Error(
      `Timed out waiting for the child's lease id, so it was stopped.${found ? `\n${found}` : ""}\n` +
        (backendId === "rex" ? "Retry, or use --terminal-backend hooks_only --headless --detach." : "Retry the spawn."),
    );
  }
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
  if (!quiet) {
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
    spawn_id: spawnId,
    ...result,
  };
}
