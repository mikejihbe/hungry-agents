import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../config/schema.js";
import { StateStore } from "../db/store.js";
import { getHandoffPathForWorktree } from "../handoff/fallback.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { selectAccount } from "../scheduler/engine.js";
import { resolveDistBundlePaths } from "../shims/profile-setup.js";
import { EXIT_QUOTA_ROLLOVER } from "../shims/shim-entry.js";
import { CapabilityTier, HarnessId } from "../types.js";

export function mapCliToOrcaAgentId(cli: HarnessId): string {
  if (cli === "agy") return "antigravity";
  return cli;
}

function buildEffectivePrompt(
  basePrompt: string,
  worktreePath: string,
): string {
  const handoffPath = getHandoffPathForWorktree(worktreePath);
  if (!existsSync(handoffPath)) {
    return basePrompt;
  }
  const handoffBody = readFileSync(handoffPath, "utf8").trim();
  return `${basePrompt}\n\n---\n## Prior Quota-Rollover Handoff (\`.hungry-agents/handoff.md\`)\n\n${handoffBody}\n`;
}

export interface DispatchOptions {
  tier?: CapabilityTier;
  cli?: HarnessId;
  orca?: boolean;
  prompt?: string;
  specFile?: string;
  taskTitle?: string;
  worktree?: string;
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
    exit_code: number;
    orca_result?: unknown;
  }>;
} {
  const config = loadConfig(paths);
  const tier = opts.tier ?? config.defaults.default_tier;
  const maxRollovers = opts.maxRollovers ?? 3;
  const cwd = process.cwd();

  const initialPrompt = opts.specFile
    ? readFileSync(opts.specFile, "utf8")
    : (opts.prompt ?? "");

  if (!initialPrompt.trim() && (!opts.extraArgs || opts.extraArgs.length === 0)) {
    throw new Error(
      `dispatch requires --prompt "<text>", --spec-file <path>, or pass-through CLI arguments after "--"`,
    );
  }

  // Mode A: Orca supervised worker dispatch
  if (opts.orca) {
    const store = new StateStore(paths.dbFile);
    const routing = selectAccount(config, store, {
      tier,
      cli: opts.cli,
      worktreePath: cwd,
      surface: "dispatch",
    });
    store.close();

    if (!routing.chosen) {
      throw new Error(
        `No eligible account available for tier "${tier}". Run "hungry-agents explain --tier ${tier}" for details.`,
      );
    }

    const orcaBin = process.env.ORCA_CLI_COMMAND || "orca";
    const orcaAgent = mapCliToOrcaAgentId(routing.chosen.cli);
    const effectiveSpec = buildEffectivePrompt(initialPrompt, cwd);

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
          exit_code: 0,
          orca_result: parsed,
        },
      ],
    };
  }

  // Mode B: Standalone cross-account & cross-harness rollover loop
  const bundles = resolveDistBundlePaths();
  const attempts: Array<{
    account_id: string;
    cli: HarnessId;
    exit_code: number;
  }> = [];
  const triedInBurst = new Set<string>();

  for (let attempt = 0; attempt <= maxRollovers; attempt++) {
    const store = new StateStore(paths.dbFile);
    const routing = selectAccount(config, store, {
      tier,
      cli: opts.cli,
      worktreePath: cwd,
      surface: "dispatch",
    });
    store.close();

    // Pick top eligible candidate not already exhausted in this rollover chain if possible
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
    const effectivePrompt = buildEffectivePrompt(initialPrompt, cwd);

    const cliArgs = buildHeadlessOrPromptArgs(
      candidate.cli,
      effectivePrompt,
      opts.extraArgs ?? [],
    );

    const res = spawnSync(
      bundles.nodeExecPath,
      [
        "--no-warnings=ExperimentalWarning",
        bundles.shimMjs,
        "--shim-cli",
        candidate.cli,
        "--",
        ...cliArgs,
      ],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          HUNGRY_AGENTS_FORCE_ACCOUNT: candidate.account_id,
          HUNGRY_AGENTS_TIER: tier,
        },
      },
    );

    const exitCode = res.status ?? 1;
    attempts.push({
      account_id: candidate.account_id,
      cli: candidate.cli,
      exit_code: exitCode,
    });

    if (exitCode !== EXIT_QUOTA_ROLLOVER) {
      return { ok: exitCode === 0, attempts };
    }

    process.stderr.write(
      `[hungry-agents] Account "${candidate.account_id}" exited for quota rollover (75). Rolling task over to next eligible slot...\n`,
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
    case "opencode":
      return ["run", prompt];
  }
}
