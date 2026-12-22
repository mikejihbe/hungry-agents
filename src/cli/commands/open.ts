import { parseArgs } from "node:util";
import { loadConfig } from "../../config/schema.js";
import { HungryPaths } from "../../paths.js";
import {
  newLeaseOutFilePath,
  readSpawnedLeaseId,
  routeWorkForTier,
  runShimSessionSync,
} from "../../session/routed-launcher.js";
import { resolveDistBundlePaths } from "../../shims/harness-artifacts.js";
import { FsStateStore } from "../../state/fs-store.js";
import { CapabilityTier, HarnessId } from "../../types.js";
import { parseCliFlag, parseTierFlag } from "../flags.js";

export interface OpenOptions {
  tier?: CapabilityTier;
  cli?: HarnessId;
  extraArgs?: string[];
  worktreePath?: string;
}

export interface OpenResult {
  ok: boolean;
  account_id: string;
  cli: HarnessId;
  tier: CapabilityTier;
  lease_id: string | null;
  exit_code: number;
}

export interface OpenDeps {
  launchSession?: typeof runShimSessionSync;
}

export async function runOpen(
  opts: OpenOptions,
  paths: HungryPaths,
  deps: OpenDeps = {},
): Promise<OpenResult> {
  const config = loadConfig(paths);
  const store = new FsStateStore(paths);
  const tier = opts.tier ?? config.defaults.default_tier;
  const routing = await routeWorkForTier(config, store, paths, {
    tier,
    cli: opts.cli,
    worktreePath: opts.worktreePath ?? process.cwd(),
  });

  if (!routing.chosen) {
    const cliSuffix = opts.cli ? ` (cli=${opts.cli})` : "";
    throw new Error(
      `No eligible account found for tier "${tier}"${cliSuffix}. Run "hungry-agents status" or "hungry-agents explain" to inspect.`,
    );
  }

  const chosen = routing.chosen;
  const bundles = resolveDistBundlePaths();
  const leaseOutFile = newLeaseOutFilePath();
  const launch = deps.launchSession ?? runShimSessionSync;
  const res = launch(bundles, {
    bundles,
    cli: chosen.cli,
    accountId: chosen.account_id,
    tier,
    cliArgs: opts.extraArgs ?? [],
    leaseOutFile,
  });

  const leaseId = readSpawnedLeaseId(store, res.leaseOutFile);
  const exitCode = res.status ?? 1;
  return {
    ok: exitCode === 0,
    account_id: chosen.account_id,
    cli: chosen.cli,
    tier,
    lease_id: leaseId,
    exit_code: exitCode,
  };
}

export async function tryOpenCommand(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
  if (subcmd !== "open") return false;

  const dashDashIdx = rawArgv.indexOf("--");
  const ownArgs =
    dashDashIdx === -1 ? rawArgv.slice(1) : rawArgv.slice(1, dashDashIdx);
  const passthrough =
    dashDashIdx === -1 ? [] : rawArgv.slice(dashDashIdx + 1);

  const { values } = parseArgs({
    args: ownArgs,
    options: {
      tier: { type: "string" },
      cli: { type: "string" },
    },
  });

  const config = loadConfig(paths);
  const res = await runOpen(
    {
      tier: parseTierFlag(values.tier, config.defaults.default_tier),
      cli: parseCliFlag(values.cli),
      extraArgs: passthrough,
    },
    paths,
  );
  if (res.exit_code !== 0) {
    process.exitCode = res.exit_code;
  }
  return true;
}
