import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config/schema.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { emitScopeWarning } from "../project/scope.js";
import { selectAccount } from "../scheduler/engine.js";
import { ensureFreshProbesForRouting } from "../scheduler/probe-refresh.js";
import { resolveDistBundlePaths } from "../shims/profile-setup.js";
import { EXIT_QUOTA_ROLLOVER } from "../shims/shim-entry.js";
import { FsStateStore } from "../state/fs-store.js";
import { CapabilityTier, HarnessId } from "../types.js";

function buildEffectivePromptWithLeaseHandoff(
  basePrompt: string,
  handoffFilePath: string | null,
): string {
  if (!handoffFilePath || !existsSync(handoffFilePath)) {
    return basePrompt;
  }
  const handoffBody = readFileSync(handoffFilePath, "utf8").trim();
  return `${basePrompt}\n\n---\n## Prior Quota-Rollover Handoff (\`${handoffFilePath}\`)\n\n${handoffBody}\n`;
}

export interface DispatchOptions {
  tier?: CapabilityTier;
  cli?: HarnessId;
  prompt?: string;
  specFile?: string;
  resumeLeaseId?: string;
  maxRollovers?: number;
  extraArgs?: string[];
}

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
  const tier = opts.tier ?? config.defaults.default_tier;
  const maxRollovers = opts.maxRollovers ?? 3;
  const cwd = process.cwd();

  const initialPrompt = opts.specFile
    ? readFileSync(opts.specFile, "utf8")
    : (opts.prompt ?? "");

  // No prompt, spec, resume lease, or pass-through args: open an interactive
  // session on the best account instead of a headless `-p` run.
  const interactive =
    !initialPrompt.trim() &&
    !opts.resumeLeaseId &&
    (!opts.extraArgs || opts.extraArgs.length === 0);

  let activeResumeLeaseId: string | null = opts.resumeLeaseId ?? null;
  let activeHandoffPath: string | null = activeResumeLeaseId
    ? store.handoffFilePath(activeResumeLeaseId)
    : null;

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
    await ensureFreshProbesForRouting(config, store, paths, { cli: opts.cli });
    const routing = selectAccount(config, store, {
      tier,
      cli: opts.cli,
      worktreePath: cwd,
    });
    if (attempt === 0) {
      emitScopeWarning(
        (line) => process.stderr.write(line),
        routing.scope_warning,
      );
    }

    const candidate =
      routing.candidates.find(
        (c) => c.eligible && !triedInBurst.has(c.account_id),
      ) ?? routing.chosen;

    if (!candidate) {
      throw new Error(
        `All eligible accounts exhausted after ${attempts.length} attempt(s) for tier "${tier}". Run "hungry-agents status" to inspect cooldowns.`,
      );
    }

    triedInBurst.add(candidate.account_id);
    let cliArgs: string[];
    if (interactive) {
      // First launch: bare session. After a rollover: seed the new session
      // with the prior lease's handoff so the user picks up where they left off.
      const seed =
        activeHandoffPath && existsSync(activeHandoffPath)
          ? buildEffectivePromptWithLeaseHandoff(
              "Continue from the attached quota-rollover handoff.",
              activeHandoffPath,
            )
          : "";
      cliArgs = buildInteractiveArgs(candidate.cli, seed);
    } else {
      const effectivePrompt = buildEffectivePromptWithLeaseHandoff(
        initialPrompt || "Continue from the attached quota-rollover handoff.",
        activeHandoffPath,
      );
      cliArgs = buildHeadlessOrPromptArgs(
        candidate.cli,
        effectivePrompt,
        opts.extraArgs ?? [],
      );
    }

    const leaseOutFile = join(
      tmpdir(),
      `ha-lease-${process.pid}-${randomUUID().slice(0, 8)}.txt`,
    );

    const res = spawnSync(
      bundles.nodeExecPath,
      [bundles.shimMjs, "--shim-cli", candidate.cli, "--", ...cliArgs],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          HUNGRY_AGENTS_FORCE_ACCOUNT: candidate.account_id,
          HUNGRY_AGENTS_TIER: tier,
          HUNGRY_AGENTS_LEASE_OUT_FILE: leaseOutFile,
          ...(activeResumeLeaseId
            ? { HUNGRY_AGENTS_RESUME_LEASE: activeResumeLeaseId }
            : {}),
        },
      },
    );

    let spawnedLeaseId: string | null = null;
    if (existsSync(leaseOutFile)) {
      spawnedLeaseId = readFileSync(leaseOutFile, "utf8").trim() || null;
      rmSync(leaseOutFile, { force: true });
    }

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

    // Chain exact per-lease handoff onto the next rollover attempt
    activeResumeLeaseId = spawnedLeaseId;
    activeHandoffPath = spawnedHandoff;

    process.stderr.write(
      `[hungry-agents] Account "${candidate.account_id}" (lease ${spawnedLeaseId ?? "?"}) exited for quota rollover (75). Rolling over to next eligible slot...\n`,
    );
  }

  return { ok: false, attempts };
}

/** Args that open a CLI's interactive TUI, optionally seeded with a first prompt. */
export function buildInteractiveArgs(cli: HarnessId, prompt: string): string[] {
  if (!prompt) return [];
  switch (cli) {
    case "claude":
    case "grok":
    case "cursor":
      return [prompt];
    case "agy":
      return ["-i", prompt];
    case "opencode":
      return ["--prompt", prompt];
  }
}

export function buildHeadlessOrPromptArgs(
  cli: HarnessId,
  prompt: string,
  extraArgs: string[],
): string[] {
  if (extraArgs.length > 0) {
    return prompt ? [...extraArgs, prompt] : extraArgs;
  }
  switch (cli) {
    case "claude":
      return ["-p", prompt];
    case "grok":
      return ["-p", prompt];
    case "agy":
      return ["-p", prompt];
    case "cursor":
      return ["-p", prompt];
    case "opencode":
      return ["run", prompt];
  }
}
