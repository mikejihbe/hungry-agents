import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { loadConfig } from "../config/schema.js";
import { HungryPaths } from "../paths.js";
import { resolveDistBundlePaths } from "../shims/harness-artifacts.js";
import { FsStateStore } from "../state/fs-store.js";
import { HarnessId, CapabilityTier } from "../types.js";
import { openAgentsStore, tailLogPath } from "./db.js";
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
  const interactive =
    !initialPrompt.trim() && (!opts.extraArgs || opts.extraArgs.length === 0);
  const cliArgs = buildHarnessArgv(candidate.cli, {
    interactive,
    prompt: initialPrompt,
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

  let rexSpawnHandle: Record<string, unknown> | null = null;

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
    const rexSpawn = spawnChildInRex(paths, {
      argv: [bundles.nodeExecPath, ...shimArgv],
      env: shimEnv,
      cwd: process.cwd(),
      label: `ha-spawn-${rootLeaseId.slice(0, 8)}`,
    });
    rexSpawnHandle = rexSpawn.handle.handle_json;
    childPid = null;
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