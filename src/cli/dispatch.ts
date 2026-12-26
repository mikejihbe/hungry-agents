import { buildImportSeedPrompt } from "../session/import-context.js";
import { existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../config/schema.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { resolveDistBundlePaths } from "../shims/harness-artifacts.js";
import {
  describeCandidates,
  waitForAccount,
} from "../scheduler/recovery.js";
import { EXIT_QUOTA_ROLLOVER } from "../shims/shim-entry.js";
import { FsStateStore } from "../state/fs-store.js";
import { CapabilityTier, HarnessId } from "../types.js";
import {
  buildEffectivePromptWithLeaseHandoff,
  buildHarnessArgv,
  newLeaseOutFilePath,
  readSpawnedLeaseId,
  routeWorkForTier,
  runShimSessionSync,
} from "../session/routed-launcher.js";

import { leaseNotFound } from "./errors.js";

export type { DispatchOptions } from "./dispatch-types.js";
import type { DispatchOptions } from "./dispatch-types.js";

export {
  buildHeadlessOrPromptArgs,
  buildInteractiveArgs,
} from "../harness/argv.js";

export async function runDispatch(
  opts: DispatchOptions,
  paths: HungryPaths = resolveHungryPaths(),
): Promise<{
  ok: boolean;
  attempts: Array<{
    account_id: string;
    cli: HarnessId;
    lease_id: string | null;
    exit_code: number;
    handoff_file?: string | null;
  }>;
}> {
  const config = loadConfig(paths);
  const store = new FsStateStore(paths);
  if (opts.importContextFile && !opts.cli && !opts.preferredCli) {
    throw new Error(
      "dispatch with imported session context requires an explicit harness (--cli)",
    );
  }
  if (opts.parentLeaseId) {
    if (opts.resumeLeaseId) {
      throw new Error("dispatch cannot combine resumeLeaseId with parentLeaseId");
    }
    if (!store.getLease(opts.parentLeaseId)) {
      throw leaseNotFound(opts.parentLeaseId, "Parent lease");
    }
  }
  const tier = opts.tier ?? config.defaults.default_tier;
  const cwd = process.cwd();

  const initialPrompt = opts.specFile
    ? readFileSync(opts.specFile, "utf8")
    : (opts.prompt ?? "");

  const interactive =
    !initialPrompt.trim() &&
    !opts.resumeLeaseId &&
    (!opts.extraArgs || opts.extraArgs.length === 0);

  const resumeLeaseId = opts.resumeLeaseId ?? null;
  const handoffPath = opts.importContextFile
    ? opts.importContextFile
    : resumeLeaseId
      ? store.handoffFilePath(resumeLeaseId)
      : null;
  const interactiveSeed =
    opts.interactiveSeed ??
    (opts.importContextFile
      ? "Continue the task from the imported prior agent session."
      : "Continue from the attached quota-rollover handoff.");

  const bundles = resolveDistBundlePaths();
  let firstRoute = true;
  const { candidate, routing } = await waitForAccount({
    config,
    route: () => {
      const emitScope = firstRoute;
      firstRoute = false;
      return routeWorkForTier(config, store, paths, {
        tier,
        cli: opts.cli,
        worktreePath: cwd,
        emitScope,
      });
    },
    pick: (eligible) =>
      eligible.find((c) => c.account_id === opts.preferredAccountId) ??
      eligible.find((c) => c.cli === opts.preferredCli),
    log: (line) => process.stderr.write(`[hungry-agents] ${line}\n`),
  });

  if (!candidate) {
    throw new Error(
      `No account can take tier "${tier}", and waiting will not change that:${describeCandidates(routing)}`,
    );
  }

  let cliArgs: string[];
  if (interactive) {
    let seed = "";
    if (opts.importContextFile) {
      seed = buildImportSeedPrompt(interactiveSeed, opts.importContextFile);
    } else if (handoffPath && existsSync(handoffPath)) {
      seed = buildEffectivePromptWithLeaseHandoff(interactiveSeed, handoffPath);
    }
    cliArgs = buildHarnessArgv(candidate.cli, {
      interactive: true,
      prompt: seed,
    });
  } else {
    cliArgs = buildHarnessArgv(candidate.cli, {
      interactive: false,
      prompt: buildEffectivePromptWithLeaseHandoff(
        initialPrompt || "Continue from the attached quota-rollover handoff.",
        handoffPath,
      ),
      extraArgs: opts.extraArgs,
    });
  }

  if (opts.modelOverride && candidate.cli === opts.modelOverride.cli) {
    const { model, effort } = opts.modelOverride;
    cliArgs = ["--model", model, ...(effort ? ["--effort", effort] : []), ...cliArgs];
  }

  const leaseOutFile = newLeaseOutFilePath();
  // The shim moves the session between accounts itself.
  const res = runShimSessionSync(bundles, {
    bundles,
    cli: candidate.cli,
    accountId: candidate.account_id,
    tier,
    cliArgs,
    resumeLeaseId,
    parentLeaseId: resumeLeaseId || !opts.parentLeaseId ? null : opts.parentLeaseId,
    importContextFile: opts.importContextFile ?? null,
    leaseOutFile,
    attachAsChild: opts.attachAsChild,
    maxRollovers: opts.maxRollovers,
  });

  const spawnedLeaseId = readSpawnedLeaseId(store, leaseOutFile);
  const exitCode = res.status ?? 1;
  const ended = spawnedLeaseId ? store.getLease(spawnedLeaseId) : null;
  const spawnedHandoff = spawnedLeaseId
    ? store.handoffFilePath(spawnedLeaseId)
    : null;

  const handoffFile =
    spawnedHandoff && existsSync(spawnedHandoff) ? spawnedHandoff : null;
  // One attempt per account the session ran on; all share its lease.
  const moved = (ended?.left_accounts ?? []).map((left) => ({
    account_id: left.account_id,
    cli: config.accounts.find((a) => a.id === left.account_id)?.cli ?? candidate.cli,
    lease_id: spawnedLeaseId,
    exit_code: EXIT_QUOTA_ROLLOVER,
    handoff_file: handoffFile,
  }));
  const lastAccount = ended?.account_id ?? candidate.account_id;

  return {
    ok: exitCode === 0,
    attempts: [
      // A session that gave up while waiting never left its last account.
      ...moved.filter((a) => a.account_id !== lastAccount),
      {
        account_id: lastAccount,
        cli: ended?.cli ?? candidate.cli,
        lease_id: spawnedLeaseId,
        exit_code: exitCode,
        handoff_file: handoffFile,
      },
    ],
  };
}
