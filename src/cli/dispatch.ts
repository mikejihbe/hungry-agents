import { existsSync, readFileSync } from "node:fs";
import { claudeLaunchModel } from "../collectors/claude-model-access.js";
import { configRefresher, loadConfig } from "../config/schema.js";
import { buildHeadlessArgs, buildInteractiveArgs } from "../harness/argv.js";
import { findBinary } from "../harness/find-binary.js";
import { namedPrompt } from "../harness/session-name.js";
import { type HungryPaths, resolveHungryPaths } from "../paths.js";
import { describeCandidates, waitForAccount } from "../scheduler/recovery.js";
import { buildImportSeedPrompt } from "../session/import-context.js";
import { routeWorkForTier, runSessionSync } from "../session/routed-launcher.js";
import { EXIT_QUOTA_ROLLOVER, exportSession } from "../session/rotation.js";
import { FsStateStore } from "../state/fs-store.js";
import type { CandidateEvaluation, CapabilityTier, HarnessId, HungryConfig, RoutingResult } from "../types.js";
import { leaseNotFound } from "./errors.js";

export interface DispatchOptions {
  tier?: CapabilityTier;
  cli?: HarnessId | undefined;
  prompt?: string | undefined;
  specFile?: string | undefined;
  resumeLeaseId?: string | undefined;
  maxRollovers?: number | undefined;
  extraArgs?: string[];
  /** Markdown file seeded into an interactive TUI launch (does not claim a parent lease). */
  importContextFile?: string;
  interactiveSeed?: string;
  /** Run this model and effort instead of the tier's. */
  modelOverride?: { cli: HarnessId; model: string; effort?: string | undefined } | undefined;
  /** Register the launched session under `parentLeaseId` as a child. */
  attachAsChild?: boolean;
  /** New lease is a child of this orchestration parent (see spawn --parent-lease). */
  parentLeaseId?: string | undefined;
  /** Harness to use while it has quota; unlike `cli`, others are used when it has none. */
  preferredCli?: HarnessId;
  /** Account to use while it has quota, e.g. the one that owns a resumed session. */
  preferredAccountId?: string | undefined;
  /** Name of the session this one continues. */
  sessionName?: string | undefined;
}

interface DispatchAttempt {
  account_id: string;
  cli: HarnessId;
  lease_id: string | null;
  exit_code: number;
  handoff_file: string | null;
}

const CONTINUE_HANDOFF = "Continue from the attached quota-rollover handoff.";

function withHandoff(prompt: string, handoffFile: string | null): string {
  if (!handoffFile || !existsSync(handoffFile)) return prompt;
  const handoff = readFileSync(handoffFile, "utf8").trim();
  return `${prompt}\n\n---\n## Prior Quota-Rollover Handoff (\`${handoffFile}\`)\n\n${handoff}\n`;
}

/** True with no work to hand the CLI. An imported transcript counts as none, even when it reopens a lease. */
function opensInteractively({ importContextFile, resumeLeaseId, extraArgs = [] }: DispatchOptions, prompt: string): boolean {
  const handoffOnly = resumeLeaseId && !importContextFile;
  return !prompt.trim() && !handoffOnly && extraArgs.length === 0;
}

/** The harness args that give the chosen CLI its work, or just open it when there is none. */
function sessionArgs(cli: HarnessId, opts: DispatchOptions, prompt: string, store: FsStateStore): string[] {
  const { importContextFile, resumeLeaseId, extraArgs = [] } = opts;
  if (opensInteractively(opts, prompt)) {
    const seed = opts.interactiveSeed ?? "Continue the task from the imported prior agent session.";
    return buildInteractiveArgs(cli, importContextFile ? buildImportSeedPrompt(seed, importContextFile) : "");
  }
  const handoffFile = importContextFile ?? (resumeLeaseId ? store.handoffFilePath(resumeLeaseId) : null);
  return buildHeadlessArgs(cli, withHandoff(prompt || CONTINUE_HANDOFF, handoffFile), extraArgs);
}

/** Fails on options that contradict each other or name a lease that is gone. */
function checkOptions(opts: DispatchOptions, store: FsStateStore): void {
  if (opts.importContextFile && !opts.cli && !opts.preferredCli) {
    throw new Error("dispatch with imported session context requires an explicit harness (--cli)");
  }
  if (opts.parentLeaseId && !store.getLease(opts.parentLeaseId)) {
    throw leaseNotFound(opts.parentLeaseId, "Parent lease");
  }
}

/**
 * One attempt per account the session ran on. One that gave up while waiting
 * never left its last account.
 */
function listAttempts(
  config: HungryConfig,
  store: FsStateStore,
  candidate: CandidateEvaluation,
  { status, leaseId }: ReturnType<typeof runSessionSync>,
): DispatchAttempt[] {
  const ended = leaseId ? store.getLease(leaseId) : null;
  const handoffFile = leaseId ? store.handoffFilePath(leaseId) : null;
  const attempt = (account_id: string, cli: HarnessId | undefined, exit_code: number): DispatchAttempt => ({
    account_id,
    cli: cli ?? candidate.cli,
    lease_id: leaseId,
    exit_code,
    handoff_file: handoffFile && existsSync(handoffFile) ? handoffFile : null,
  });
  const lastAccount = ended?.account_id ?? candidate.account_id;
  const left = (ended?.left_accounts ?? []).map((l) => l.account_id).filter((id) => id !== lastAccount);
  const cliOf = (accountId: string) => config.accounts.find((a) => a.id === accountId)?.cli;
  return [
    ...left.map((id) => attempt(id, cliOf(id), EXIT_QUOTA_ROLLOVER)),
    attempt(lastAccount, ended?.cli, status ?? 1),
  ];
}

/** What to ask for and what to call it. A resumed lease keeps its old session's name. */
function readWork(config: HungryConfig, store: FsStateStore, opts: DispatchOptions) {
  const given = opts.specFile ? readFileSync(opts.specFile, "utf8") : (opts.prompt ?? "");
  const resumed = opts.resumeLeaseId ? store.getLease(opts.resumeLeaseId) : null;
  if (!resumed || opts.sessionName) return { prompt: given, sessionName: opts.sessionName };
  const { name } = exportSession(config, store.paths, resumed);
  return { prompt: given && namedPrompt(name, given), sessionName: name };
}

/** Give another account a chance to run the requested tier before accepting a downgrade. */
async function preferRequestedModel(
  routing: RoutingResult,
  config: HungryConfig,
  paths: HungryPaths,
  opts: DispatchOptions,
): Promise<RoutingResult> {
  const binary = findBinary("claude");
  if (!binary || opts.modelOverride?.cli === "claude") return routing;
  const candidates = await Promise.all(routing.candidates.map(async (c) => {
    if (!c.eligible || c.cli !== "claude") return c;
    const account = config.accounts.find((a) => a.id === c.account_id)!;
    const selection = await claudeLaunchModel({
      account, binary, tier: c.tier, modelSpec: c.model_spec, userArgv: opts.extraArgs ?? [],
    }, paths);
    return selection?.tier === c.tier ? c : { ...c, eligible: false };
  }));
  const chosen = candidates.find((c) => c.eligible);
  return chosen ? { ...routing, candidates, chosen } : routing;
}

export async function runDispatch(
  opts: DispatchOptions,
  paths: HungryPaths = resolveHungryPaths(),
): Promise<{ ok: boolean; attempts: DispatchAttempt[] }> {
  const config = loadConfig(paths);
  const store = new FsStateStore(paths);
  checkOptions(opts, store);
  const tier = opts.tier ?? config.defaults.default_tier;
  const { prompt, sessionName } = readWork(config, store, opts);

  let emitScope = true;
  const log = (line: string) => void process.stderr.write(`[hungry-agents] ${line}\n`);
  const refresh = configRefresher(config, paths, log);
  const { candidate, routing } = await waitForAccount({
    config,
    route: async () => {
      const current = refresh();
      const routed = await routeWorkForTier(current, store, paths, { tier, cli: opts.cli, emitScope });
      emitScope = false;
      return preferRequestedModel(routed, current, paths, opts);
    },
    pick: (eligible) =>
      eligible.find((c) => c.account_id === opts.preferredAccountId) ??
      eligible.find((c) => c.cli === opts.preferredCli),
    log,
  });
  if (!candidate) {
    throw new Error(
      `No account can take tier "${tier}", and waiting will not change that:${describeCandidates(routing)}`,
    );
  }

  const cliArgs = sessionArgs(candidate.cli, opts, prompt, store);
  if (opts.modelOverride?.cli === candidate.cli) {
    const { model, effort } = opts.modelOverride;
    cliArgs.unshift("--model", model, ...(effort ? ["--effort", effort] : []));
  }

  // The session moves between accounts by itself.
  const session = runSessionSync({
    cli: candidate.cli,
    accountId: candidate.account_id,
    tier,
    cliArgs,
    resumeLeaseId: opts.resumeLeaseId,
    parentLeaseId: opts.parentLeaseId,
    importContextFile: opts.importContextFile,
    attachAsChild: opts.attachAsChild,
    maxRollovers: opts.maxRollovers,
    sessionName,
  });
  return { ok: session.status === 0, attempts: listAttempts(config, store, candidate, session) };
}
