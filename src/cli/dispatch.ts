import { buildImportSeedPrompt } from "../session/import-context.js";
import { existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../config/schema.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { resolveDistBundlePaths } from "../shims/harness-artifacts.js";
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
      throw new Error(`Parent lease "${opts.parentLeaseId}" not found`);
    }
  }
  const tier = opts.tier ?? config.defaults.default_tier;
  const maxRollovers = opts.maxRollovers ?? 3;
  const cwd = process.cwd();

  const initialPrompt = opts.specFile
    ? readFileSync(opts.specFile, "utf8")
    : (opts.prompt ?? "");

  const interactive =
    !initialPrompt.trim() &&
    !opts.resumeLeaseId &&
    (!opts.extraArgs || opts.extraArgs.length === 0);

  let activeResumeLeaseId: string | null = opts.resumeLeaseId ?? null;
  let activeHandoffPath: string | null = opts.importContextFile
    ? opts.importContextFile
    : activeResumeLeaseId
      ? store.handoffFilePath(activeResumeLeaseId)
      : null;
  const interactiveSeed =
    opts.interactiveSeed ??
    (opts.importContextFile
      ? "Continue the task from the imported prior agent session."
      : "Continue from the attached quota-rollover handoff.");

  const bundles = resolveDistBundlePaths();
  const attempts: Array<{
    account_id: string;
    cli: HarnessId;
    lease_id: string | null;
    exit_code: number;
    handoff_file?: string | null;
  }> = [];
  const triedInBurst = new Set<string>();

  for (let attempt = 0; attempt <= maxRollovers; attempt++) {
    const routing = await routeWorkForTier(config, store, paths, {
      tier,
      cli: opts.cli,
      worktreePath: cwd,
      emitScope: attempt === 0,
    });

    const untried = routing.candidates.filter(
      (c) => c.eligible && !triedInBurst.has(c.account_id),
    );
    const candidate =
      untried.find((c) => c.account_id === opts.preferredAccountId) ??
      untried.find((c) => c.cli === opts.preferredCli) ??
      untried[0] ??
      routing.chosen;

    if (!candidate) {
      const reasons = routing.candidates
        .map((c) => `\n  - ${c.account_id}: ${c.disqualify_reason ?? "ineligible"}`)
        .join("");
      throw new Error(
        `No account can take tier "${tier}" after ${attempts.length} attempt(s):${reasons || " none are configured."}`,
      );
    }

    triedInBurst.add(candidate.account_id);
    let cliArgs: string[];
    if (interactive) {
      let seed = "";
      if (attempt === 0 && opts.importContextFile) {
        seed = buildImportSeedPrompt(interactiveSeed, opts.importContextFile);
      } else if (activeHandoffPath && existsSync(activeHandoffPath)) {
        seed = buildEffectivePromptWithLeaseHandoff(
          interactiveSeed,
          activeHandoffPath,
        );
      }
      cliArgs = buildHarnessArgv(candidate.cli, {
        interactive: true,
        prompt: seed,
      });
    } else {
      const effectivePrompt = buildEffectivePromptWithLeaseHandoff(
        initialPrompt || "Continue from the attached quota-rollover handoff.",
        activeHandoffPath,
      );
      cliArgs = buildHarnessArgv(candidate.cli, {
        interactive: false,
        prompt: effectivePrompt,
        extraArgs: opts.extraArgs,
      });
    }

    if (opts.modelOverride && candidate.cli === opts.modelOverride.cli) {
      const { model, effort } = opts.modelOverride;
      cliArgs = [
        "--model",
        model,
        ...(effort ? ["--effort", effort] : []),
        ...cliArgs,
      ];
    }

    const leaseOutFile = newLeaseOutFilePath();
    const res = runShimSessionSync(bundles, {
      bundles,
      cli: candidate.cli,
      accountId: candidate.account_id,
      tier,
      cliArgs,
      resumeLeaseId: activeResumeLeaseId,
      parentLeaseId:
        activeResumeLeaseId || !opts.parentLeaseId ? null : opts.parentLeaseId,
      importContextFile: opts.importContextFile ?? null,
      leaseOutFile,
      attachAsChild: opts.attachAsChild,
    });

    const spawnedLeaseId = readSpawnedLeaseId(store, leaseOutFile);
    const exitCode = res.status ?? 1;
    const spawnedHandoff = spawnedLeaseId
      ? store.handoffFilePath(spawnedLeaseId)
      : null;

    attempts.push({
      account_id: candidate.account_id,
      cli: candidate.cli,
      lease_id: spawnedLeaseId,
      exit_code: exitCode,
      handoff_file:
        spawnedHandoff && existsSync(spawnedHandoff) ? spawnedHandoff : null,
    });

    if (exitCode !== EXIT_QUOTA_ROLLOVER) {
      return { ok: exitCode === 0, attempts };
    }

    activeResumeLeaseId = spawnedLeaseId;
    activeHandoffPath = spawnedHandoff;

    process.stderr.write(
      `[hungry-agents] Account "${candidate.account_id}" (lease ${spawnedLeaseId ?? "?"}) exited for quota rollover (75). Rolling over to next eligible slot...\n`,
    );
  }

  return { ok: false, attempts };
}