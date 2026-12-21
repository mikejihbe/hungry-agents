import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHeadlessOrPromptArgs,
  buildInteractiveArgs,
} from "../cli/dispatch.js";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../config/schema.js";
import { HungryPaths } from "../paths.js";
import { emitScopeWarning } from "../project/scope.js";
import { selectAccount } from "../scheduler/engine.js";
import { ensureFreshProbesForRouting } from "../scheduler/probe-refresh.js";
import { resolveDistBundlePaths } from "../shims/profile-setup.js";
import { FsStateStore } from "../state/fs-store.js";
import { HarnessId, CapabilityTier } from "../types.js";
import { openAgentsStore, tailLogPath } from "./db.js";
import { resolveRootLeaseId } from "./root-lease.js";
import {
  DEFAULT_TERMINAL_BACKEND_ID,
  resolveTerminalBackend,
} from "./terminal-backends/registry.js";
import { supervisorSpawnPty } from "./supervisor-client.js";
import { ensureSupervisor } from "./supervisor.js";

export interface SpawnOptions {
  tier?: CapabilityTier;
  cli?: HarnessId;
  prompt?: string;
  specFile?: string;
  parent_lease_id?: string;
  terminal_backend?: string;
  detach?: boolean;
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
  pid: number | null;
}

async function waitForLeaseOutFile(
  leaseOutFile: string,
  timeoutMs: number,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(leaseOutFile)) {
      const id = readFileSync(leaseOutFile, "utf8").trim();
      rmSync(leaseOutFile, { force: true });
      return id || null;
    }
    await delay(50);
  }
  return null;
}

function buildChildArgv(
  cli: HarnessId,
  prompt: string,
  interactive: boolean,
  extraArgs: string[],
): string[] {
  if (interactive) {
    return buildInteractiveArgs(cli, prompt);
  }
  return buildHeadlessOrPromptArgs(cli, prompt, extraArgs);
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
  const terminalBackend =
    opts.terminal_backend?.trim() || DEFAULT_TERMINAL_BACKEND_ID;
  const backend = resolveTerminalBackend(terminalBackend);
  const bundles = resolveDistBundlePaths();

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

  await ensureFreshProbesForRouting(config, store, paths, { cli: opts.cli });
  const routing = selectAccount(config, store, {
    tier,
    cli: opts.cli,
    worktreePath: process.cwd(),
  });
  emitScopeWarning((line) => process.stderr.write(line), routing.scope_warning);

  const candidate = routing.chosen;
  if (!candidate?.eligible) {
    throw new Error(
      `No eligible account for tier "${tier}"${opts.cli ? ` cli=${opts.cli}` : ""}. Run hungry-agents status.`,
    );
  }

  const initialPrompt = opts.specFile
    ? readFileSync(opts.specFile, "utf8")
    : (opts.prompt ?? "");
  const interactive =
    !initialPrompt.trim() && (!opts.extraArgs || opts.extraArgs.length === 0);
  const cliArgs = buildChildArgv(
    candidate.cli,
    initialPrompt,
    interactive,
    opts.extraArgs ?? [],
  );

  const leaseOutFile = join(
    tmpdir(),
    `ha-spawn-lease-${process.pid}-${randomUUID().slice(0, 8)}.txt`,
  );

  const shimEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HUNGRY_AGENTS_FORCE_ACCOUNT: candidate.account_id,
    HUNGRY_AGENTS_TIER: tier,
    HUNGRY_AGENTS_PARENT_LEASE_ID: parentLeaseId,
    HUNGRY_AGENTS_LEASE_OUT_FILE: leaseOutFile,
    HUNGRY_AGENTS_SHIM_DEPTH: String(
      Number(process.env.HUNGRY_AGENTS_SHIM_DEPTH ?? "0") + 1,
    ),
  };
  delete shimEnv.HUNGRY_AGENTS_RESUME_LEASE;

  const shimArgv = [
    bundles.shimMjs,
    "--shim-cli",
    candidate.cli,
    "--",
    ...cliArgs,
  ];

  let childPid: number | null = null;
  const detached = opts.detach === true;

  if (terminalBackend === "internal" && !detached) {
    throw new Error(
      'terminal backend "internal" requires --detach (supervisor owns the child PTY)',
    );
  }

  if (terminalBackend === "internal") {
    const supervised = await supervisorSpawnPty(paths, rootLeaseId, {
      argv: [bundles.nodeExecPath, ...shimArgv],
      env: shimEnv,
      cwd: process.cwd(),
      leaseOutFile: leaseOutFile,
    });
    childPid = supervised.pid;
  } else if (detached) {
    const child = spawn(bundles.nodeExecPath, shimArgv, {
      detached: true,
      stdio: "ignore",
      env: shimEnv,
    });
    child.unref();
    childPid = child.pid ?? null;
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

  const spawnId = randomUUID();
  const agents = openAgentsStore(paths);
  try {
    const spawnSeq = agents.nextSpawnSeq(rootLeaseId);
    const tailPath =
      terminalBackend === "internal"
        ? tailLogPath(paths, rootLeaseId, childLeaseId)
        : null;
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
          : null,
      tail_log_path: tailPath,
    });
  } finally {
    agents.close();
  }

  if (!process.env.HUNGRY_AGENTS_QUIET) {
    process.stderr.write(
      `[hungry-agents] Spawned child lease ${childLeaseId.slice(0, 8)}… ` +
        `(${candidate.account_id}, ${candidate.cli}, backend=${terminalBackend})\n`,
    );
  }

  return {
    ok: true,
    child_lease_id: childLeaseId,
    spawn_id: spawnId,
    root_lease_id: rootLeaseId,
    parent_lease_id: parentLeaseId,
    account_id: candidate.account_id,
    cli: candidate.cli,
    terminal_backend: terminalBackend,
    detached,
    pid: childPid,
  };
}