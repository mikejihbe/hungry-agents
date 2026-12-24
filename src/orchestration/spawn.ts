import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "../config/schema.js";
import { HungryPaths } from "../paths.js";
import { resolveDistBundlePaths } from "../shims/harness-artifacts.js";
import { FsStateStore } from "../state/fs-store.js";
import { HarnessId, CapabilityTier } from "../types.js";
import { AgentsStore, openAgentsStore, tailLogPath } from "./db.js";
import { resolveRootLeaseId } from "./root-lease.js";
import {
  resolveSpawnTerminalBackend,
  resolveTerminalBackend,
} from "./terminal-backends/registry.js";
import { supervisorSpawnPty } from "./supervisor-client.js";
import { ensureSupervisor } from "./supervisor.js";
import {
  buildHarnessArgv,
  buildShimLaunchEnv,
  buildShimNodeArgv,
  newLeaseOutFilePath,
  routeWorkForTier,
  waitForLeaseOutFile,
} from "../session/routed-launcher.js";
import { waitInstruction } from "../hooks/mail-watch.js";

export interface SpawnOptions {
  tier?: CapabilityTier;
  cli?: HarnessId;
  prompt?: string;
  specFile?: string;
  parent_lease_id?: string;
  terminal_backend?: string;
  detach?: boolean;
  /** Force interactive TUI mode (default true on rex/internal, false on hooks_only when prompt is set). */
  interactive?: boolean;
  /** Force non-interactive headless one-shot mode (`-p` / `run`). */
  headless?: boolean;
  /** Focus newly opened terminal window on backends that support it (Rex default: true). */
  focus?: boolean;
  /** Custom block/window label override. */
  label?: string;
  extraArgs?: string[];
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
 * Grok pre-approves `hungry-agents` only as a whole command. A child that chains
 * it to anything else is refused when headless, and never reports.
 */
export function childPrompt(cli: HarnessId, prompt: string): string {
  if (cli !== "grok" || !prompt.trim()) return prompt;
  return `${prompt}\n\nRun each \`hungry-agents\` command on its own, with nothing chained before or after it (no \`cd\`, \`echo\`, \`&&\`, \`;\` or pipes). Chained commands need an approval you may not get.`;
}

function computeChildDepth(store: FsStateStore, parentLeaseId: string): number {
  let depth = 1;
  let cur: string | null = parentLeaseId;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const rec = store.getLease(cur);
    if (!rec?.parent_lease_id) break;
    depth++;
    cur = rec.parent_lease_id;
  }
  return depth;
}

/** Indented leftnav title that makes child windows read as a tree. */
export function childWindowLabel(
  store: FsStateStore,
  parentLeaseId: string,
  seq: number,
  child: { cli: string; account_id: string },
  name?: string,
): string {
  const depth = computeChildDepth(store, parentLeaseId);
  // Rex strips leading spaces, even non-breaking ones; a blank braille cell stays.
  const indent = "\u2800\u2800".repeat(Math.max(0, depth - 1));
  return `${indent}↳ #${seq} ${name?.trim() || `${child.cli} (${child.account_id})`}`;
}

function parseWindowIdFromHandle(rawJson: string | null): string | null {
  if (!rawJson?.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson) as { window_id?: unknown };
    return typeof parsed.window_id === "string" && parsed.window_id.trim()
      ? parsed.window_id.trim()
      : null;
  } catch {
    return null;
  }
}

export function collectRexAnchorWindows(
  agents: AgentsStore,
  rootLeaseId: string,
  parentLeaseId: string,
): string[] {
  const rows = agents.listSpawnsForRoot(rootLeaseId);
  const siblingWindows: string[] = [];
  let parentOwnWindow: string | null = null;
  for (const r of rows) {
    if (r.terminal_backend !== "rex") continue;
    const win = parseWindowIdFromHandle(r.backend_handle_json);
    if (!win) continue;
    if (r.parent_lease_id === parentLeaseId) {
      siblingWindows.push(win);
    }
    if (r.child_lease_id === parentLeaseId) {
      parentOwnWindow = win;
    }
  }
  // Most recent sibling first so #1, #2, #3 stay ordered chronologically beneath their parent.
  const ordered = siblingWindows.reverse();
  if (parentOwnWindow) ordered.push(parentOwnWindow);
  return ordered;
}

export async function runSpawn(
  opts: SpawnOptions,
  paths: HungryPaths,
): Promise<SpawnResult> {
  const store = new FsStateStore(paths);
  const config = loadConfig(paths);
  const tier = opts.tier ?? config.defaults.default_tier;
  const parentLeaseId =
    opts.parent_lease_id ??
    process.env.HUNGRY_AGENTS_LEASE_ID ??
    null;
  if (!parentLeaseId) {
    throw new Error(
      "spawn requires HUNGRY_AGENTS_LEASE_ID on the parent or --parent-lease",
    );
  }
  const parentLease = store.getLease(parentLeaseId);
  if (!parentLease) {
    throw new Error(`Parent lease "${parentLeaseId}" not found`);
  }

  const rootLeaseId =
    resolveRootLeaseId(store, parentLeaseId) ?? parentLeaseId;
  const terminalBackend = resolveSpawnTerminalBackend(
    paths,
    opts.terminal_backend,
  );
  const backend = resolveTerminalBackend(terminalBackend);
  const bundles = resolveDistBundlePaths();

  if (
    terminalBackend === "rex" &&
    !opts.terminal_backend?.trim() &&
    !process.env.HUNGRY_AGENTS_TERMINAL_BACKEND?.trim() &&
    !process.env.HUNGRY_AGENTS_QUIET
  ) {
    process.stderr.write(
      "[hungry-agents] Spawn terminal backend: rex (inferred from REX_BLOCK)\n",
    );
  }

  if (terminalBackend === "internal") {
    await ensureSupervisor(paths, rootLeaseId, bundles);
  } else if (
    terminalBackend !== "hooks_only" &&
    !backend.available(paths)
  ) {
    throw new Error(
      `Terminal backend "${terminalBackend}" is not available (${backend.label})`,
    );
  }

  const routing = await routeWorkForTier(config, store, paths, {
    tier,
    cli: opts.cli,
  });

  const candidate = routing.chosen;
  if (!candidate?.eligible) {
    throw new Error(
      `No eligible account for tier "${tier}"${opts.cli ? ` cli=${opts.cli}` : ""}. Run hungry-agents status.`,
    );
  }

  const initialPrompt = opts.specFile
    ? readFileSync(opts.specFile, "utf8")
    : (opts.prompt ?? "");
  const isPtyBackend =
    terminalBackend === "rex" || terminalBackend === "internal";
  const hasRawExtraArgs = Boolean(opts.extraArgs && opts.extraArgs.length > 0);
  const interactive =
    opts.headless === true || opts.interactive === false
      ? false
      : opts.interactive === true
        ? true
        : hasRawExtraArgs
          ? !initialPrompt.trim()
          : isPtyBackend
            ? true
            : !initialPrompt.trim();
  const cliArgs = buildHarnessArgv(candidate.cli, {
    interactive,
    prompt: childPrompt(candidate.cli, initialPrompt),
    extraArgs: opts.extraArgs,
  });

  const leaseOutFile = newLeaseOutFilePath("ha-spawn-lease");

  const shimEnv = buildShimLaunchEnv({
    bundles,
    cli: candidate.cli,
    accountId: candidate.account_id,
    tier,
    cliArgs,
    parentLeaseId,
    leaseOutFile,
    // Child is invoked via `node shim.mjs` (not the PATH shim wrapper); reset depth.
    shimDepth: 0,
  });

  const shimArgv = buildShimNodeArgv(bundles, candidate.cli, cliArgs);

  let childPid: number | null = null;
  let detached = opts.detach === true;
  if (terminalBackend === "rex") {
    if (opts.detach === false) {
      throw new Error(
        'terminal backend "rex" cannot be used with --detach=false',
      );
    }
    detached = true;
  }

  if (terminalBackend === "internal" && !detached) {
    throw new Error(
      'terminal backend "internal" requires --detach (supervisor owns the child PTY)',
    );
  }

  const spawnId = randomUUID();
  let plannedSeq = 1;
  let rexAnchorCandidates: string[] = [];
  if (terminalBackend === "rex") {
    const preAgents = openAgentsStore(paths);
    try {
      plannedSeq = preAgents.nextSpawnSeq(rootLeaseId);
      rexAnchorCandidates = collectRexAnchorWindows(
        preAgents,
        rootLeaseId,
        parentLeaseId,
      );
    } finally {
      preAgents.close();
    }
  }

  let rexSpawnHandle: Record<string, unknown> | null = null;
  let detachedTailPath: string | null = null;

  if (terminalBackend === "internal") {
    const supervised = await supervisorSpawnPty(paths, rootLeaseId, {
      argv: [bundles.nodeExecPath, ...shimArgv],
      env: shimEnv,
      cwd: process.cwd(),
      leaseOutFile: leaseOutFile,
    });
    childPid = supervised.pid;
  } else if (terminalBackend === "rex") {
    const { spawnChildInRex } = await import("./terminal-backends/rex.js");
    // A caller's label names the child; the tree prefix stays either way.
    const windowLabel = childWindowLabel(
      store,
      parentLeaseId,
      plannedSeq,
      candidate,
      opts.label,
    );
    const blockLabel =
      opts.label?.trim() ||
      `ha-${candidate.cli}-${plannedSeq}-${rootLeaseId.slice(0, 6)}`;
    const rexSpawn = spawnChildInRex(paths, {
      argv: [bundles.nodeExecPath, ...shimArgv],
      env: shimEnv,
      cwd: process.cwd(),
      label: blockLabel,
      windowLabel,
      candidateAfterWindowIds: rexAnchorCandidates,
      focus: opts.focus,
      keepOpen: !interactive,
    });
    rexSpawnHandle = rexSpawn.handle.handle_json;
    childPid = null;
  } else if (detached) {
    detachedTailPath = tailLogPath(paths, rootLeaseId, spawnId);
    mkdirSync(dirname(detachedTailPath), { recursive: true });
    const outFd = openSync(detachedTailPath, "a");
    try {
      const child = spawn(bundles.nodeExecPath, shimArgv, {
        detached: true,
        stdio: ["ignore", outFd, outFd],
        env: shimEnv,
      });
      child.unref();
      childPid = child.pid ?? null;
    } finally {
      closeSync(outFd);
    }
  } else {
    const res = spawnSync(bundles.nodeExecPath, shimArgv, {
      stdio: "inherit",
      env: shimEnv,
    });
    childPid = res.pid ?? null;
    if ((res.status ?? 1) !== 0) {
      return {
        ok: false,
        child_lease_id: null,
        spawn_id: null,
        root_lease_id: rootLeaseId,
        parent_lease_id: parentLeaseId,
        account_id: candidate.account_id,
        cli: candidate.cli,
        terminal_backend: terminalBackend,
        detached: false,
        interactive,
        pid: childPid,
      };
    }
  }

  const childLeaseId = await waitForLeaseOutFile(
    leaseOutFile,
    detached ? 15_000 : 2_000,
  );
  if (!childLeaseId) {
    throw new Error(
      detached
        ? "Timed out waiting for child lease id (child may still be starting)"
        : "Child exited without writing a lease id",
    );
  }

  const agents = openAgentsStore(paths);
  try {
    const spawnSeq = agents.nextSpawnSeq(rootLeaseId);
    const tailPath =
      terminalBackend === "internal"
        ? tailLogPath(paths, rootLeaseId, childLeaseId)
        : detachedTailPath;
    agents.upsertSpawn({
      spawn_id: spawnId,
      root_lease_id: rootLeaseId,
      parent_lease_id: parentLeaseId,
      child_lease_id: childLeaseId,
      spawn_seq: spawnSeq,
      terminal_backend: terminalBackend,
      backend_handle_json:
        terminalBackend === "internal"
          ? JSON.stringify({
              child_lease_id: childLeaseId,
              child_pid: childPid,
              mode: "supervised-pty",
            })
          : terminalBackend === "rex" && rexSpawnHandle
            ? JSON.stringify({
                ...rexSpawnHandle,
                child_lease_id: childLeaseId,
                mode: "rex-block",
              })
            : null,
      tail_log_path: tailPath,
    });
  } finally {
    agents.close();
  }

  if (!process.env.HUNGRY_AGENTS_QUIET) {
    process.stderr.write(
      `[hungry-agents] Spawned child lease ${childLeaseId.slice(0, 8)}… ` +
        `(${candidate.account_id}, ${candidate.cli}, backend=${terminalBackend}, mode=${interactive ? "interactive" : "headless"})\n`,
    );
  }

  // Claude parents are woken by a hook; the others need a background command.
  const parentCli = store.getLease(parentLeaseId)?.cli;
  return {
    ok: true,
    ...(parentCli && parentCli !== "claude"
      ? { next_step: waitInstruction(parentLeaseId, parentCli) }
      : {}),
    child_lease_id: childLeaseId,
    spawn_id: spawnId,
    root_lease_id: rootLeaseId,
    parent_lease_id: parentLeaseId,
    account_id: candidate.account_id,
    cli: candidate.cli,
    terminal_backend: terminalBackend,
    detached,
    interactive,
    pid: childPid,
  };
}