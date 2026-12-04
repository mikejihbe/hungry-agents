import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config/schema.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { emitScopeWarning } from "../project/scope.js";
import { selectAccount } from "../scheduler/engine.js";
import { resolveDistBundlePaths } from "../shims/profile-setup.js";
import { EXIT_QUOTA_ROLLOVER } from "../shims/shim-entry.js";
import { FsStateStore } from "../state/fs-store.js";
import { CapabilityTier, HarnessId } from "../types.js";

export function mapCliToOrcaAgentId(cli: HarnessId): string {
  if (cli === "agy") return "antigravity";
  return cli;
}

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
  orca?: boolean;
  prompt?: string;
  specFile?: string;
  taskTitle?: string;
  worktree?: string;
  resumeLeaseId?: string;
  maxRollovers?: number;
  extraArgs?: string[];
}

export function runDispatch(
  opts: DispatchOptions,
  paths: HungryPaths = resolveHungryPaths(),
): {
  ok: boolean;
  attempts: Array<{
    account_id: string;
    cli: HarnessId;
    lease_id: string | null;
    exit_code: number;
    handoff_file?: string | null;
    orca_result?: unknown;
  }>;
} {
  const config = loadConfig(paths);
  const store = new FsStateStore(paths);
  const tier = opts.tier ?? config.defaults.default_tier;
  const maxRollovers = opts.maxRollovers ?? 3;
  const cwd = process.cwd();

  const initialPrompt = opts.specFile
    ? readFileSync(opts.specFile, "utf8")
    : (opts.prompt ?? "");

  if (
    !initialPrompt.trim() &&
    !opts.resumeLeaseId &&
    (!opts.extraArgs || opts.extraArgs.length === 0)
  ) {
    throw new Error(
      `dispatch requires --prompt "<text>", --spec-file <path>, --resume-lease <id>, or pass-through CLI arguments after "--"`,
    );
  }

  let activeResumeLeaseId: string | null = opts.resumeLeaseId ?? null;
  let activeHandoffPath: string | null = activeResumeLeaseId
    ? store.handoffFilePath(activeResumeLeaseId)
    : null;

  if (opts.orca) {
    const routing = selectAccount(config, store, {
      tier,
      cli: opts.cli,
      worktreePath: cwd,
    });
    emitScopeWarning((line) => process.stderr.write(line), routing.scope_warning);

    if (!routing.chosen) {
      throw new Error(
        `No eligible account available for tier "${tier}". Run "hungry-agents explain --tier ${tier}" for details.`,
      );
    }

    const orcaBin = process.env.ORCA_CLI_COMMAND || "orca";
    const orcaAgent = mapCliToOrcaAgentId(routing.chosen.cli);
    const effectiveSpec = buildEffectivePromptWithLeaseHandoff(
      initialPrompt || "Continue from the attached quota-rollover handoff.",
      activeHandoffPath,
    );

    const orcaArgs = [
      "orchestration",
      "worker-start",
      "--agent",
      orcaAgent,
      "--worktree",
      opts.worktree ?? "new-child",
      "--spec",
      effectiveSpec,
      "--json",
    ];
    if (opts.taskTitle) {
      orcaArgs.push("--task-title", opts.taskTitle);
    }
    if (routing.chosen.model_spec.model) {
      orcaArgs.push("--model", routing.chosen.model_spec.model);
    }
    if (routing.chosen.model_spec.effort && routing.chosen.model_spec.model) {
      orcaArgs.push("--effort", routing.chosen.model_spec.effort);
    }

    const out = execFileSync(orcaBin, orcaArgs, {
      encoding: "utf8",
      env: {
        ...process.env,
        HUNGRY_AGENTS_FORCE_ACCOUNT: routing.chosen.account_id,
        HUNGRY_AGENTS_TIER: tier,
        ...(activeResumeLeaseId
          ? { HUNGRY_AGENTS_RESUME_LEASE: activeResumeLeaseId }
          : {}),
      },
    });

    let parsed: unknown = out;
    try {
      parsed = JSON.parse(out);
    } catch {
      // keep raw
    }

    return {
      ok: true,
      attempts: [
        {
          account_id: routing.chosen.account_id,
          cli: routing.chosen.cli,
          lease_id: null,
          exit_code: 0,
          orca_result: parsed,
        },
      ],
    };
  }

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
    const effectivePrompt = buildEffectivePromptWithLeaseHandoff(
      initialPrompt || "Continue from the attached quota-rollover handoff.",
      activeHandoffPath,
    );

    const cliArgs = buildHeadlessOrPromptArgs(
      candidate.cli,
      effectivePrompt,
      opts.extraArgs ?? [],
    );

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

function buildHeadlessOrPromptArgs(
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
