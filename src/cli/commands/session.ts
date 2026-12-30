import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { namedPrompt, preferredName } from "../../harness/session-name.js";
import { leaseForSession, resolveResumeParent } from "../../orchestration/attach.js";
import { markFinished, NOT_MANAGED, writeExplicitHandoff } from "../../handoff/fallback.js";
import type { HungryPaths } from "../../paths.js";
import { selectAccount } from "../../scheduler/engine.js";
import { ensureFreshProbesForRouting } from "../../scheduler/probe-refresh.js";
import {
  buildImportedSessionMarkdown,
  isLikelyHungryLeaseId,
  type LocatedProviderSession,
  locateProviderSession,
  tierForModel,
  writeImportedSessionHandoff,
} from "../../session/cross-provider-resume.js";
import {
  routeWorkForTier,
  runSessionSync,
} from "../../session/routed-launcher.js";
import { prepareSessionLaunchConfig } from "../../launch/profile-setup.js";
import { findBinary } from "../../harness/find-binary.js";
import { liveProcess } from "../../state/processes.js";
import { FsStateStore, newLease } from "../../state/fs-store.js";
import {
  type CapabilityTier,
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  type HarnessId,
  type HungryConfig,
  type LeaseRecord,
} from "../../types.js";
import { loadConfig } from "../../config/schema.js";
import {
  type Command,
  command,
  flag,
  type Invocation,
  JSON_FLAG,
  note,
  option,
  parseChoice,
  ROUTING_OPTIONS,
  say,
  sayJson,
} from "../command.js";
import { type DispatchOptions, runDispatch } from "../dispatch.js";
import { leaseNotFound } from "../errors.js";

/** Picks an account for this directory from readings that are recent enough. */
export async function routeFresh(
  { config, store, paths, tier, cli }: Invocation,
  only: HarnessId | undefined = cli,
): Promise<ReturnType<typeof selectAccount>> {
  await ensureFreshProbesForRouting(config, store, paths, { cli: only });
  return selectAccount(config, store, { tier, cli: only, worktreePath: process.cwd() });
}

export async function runOpen(
  opts: { tier?: CapabilityTier; cli?: HarnessId | undefined; extraArgs?: string[]; worktreePath?: string },
  paths: HungryPaths,
  launchSession: typeof runSessionSync = runSessionSync,
) {
  const config = loadConfig(paths);
  const store = new FsStateStore(paths);
  const tier = opts.tier ?? config.defaults.default_tier;
  const { chosen } = await routeWorkForTier(config, store, paths, {
    tier,
    cli: opts.cli,
    worktreePath: opts.worktreePath,
  });
  if (!chosen) {
    throw new Error(
      `No eligible account found for tier "${tier}"${opts.cli ? ` (cli=${opts.cli})` : ""}. ` +
        `Run "hungry-agents status" or "hungry-agents explain" to inspect.`,
    );
  }
  const { status, leaseId } = launchSession({
    cli: chosen.cli,
    accountId: chosen.account_id,
    tier,
    cliArgs: opts.extraArgs ?? [],
  });
  return {
    ok: status === 0,
    account_id: chosen.account_id,
    cli: chosen.cli,
    tier,
    lease_id: leaseId,
    exit_code: status ?? 1,
  };
}

/** The env and args a session would launch the chosen account with, without a real lease. */
function previewLaunch(
  config: HungryConfig,
  store: FsStateStore,
  paths: HungryPaths,
  tier: CapabilityTier,
  chosen: NonNullable<ReturnType<typeof selectAccount>["chosen"]>,
) {
  const account = config.accounts.find((a) => a.id === chosen.account_id)!;
  const lease = newLease({
    lease_id: "dry-run-lease",
    account_id: account.id,
    cli: account.cli,
    tier,
    model_id: chosen.model_spec.model,
    pid: process.pid,
    host: hostname(),
    worktree_path: process.cwd(),
    grace_remaining: config.defaults.wrap_up_grace_calls,
  });
  return prepareSessionLaunchConfig({
    account,
    modelSpec: chosen.model_spec,
    lease,
    handoffFilePath: store.handoffFilePath(lease.lease_id),
    userArgv: [],
    paths,
    baseEnv: {},
  });
}

/** The handoff to resume: the one named, or the only unclaimed one here. */
function handoffToResume(store: FsStateStore, typed: string | undefined): string {
  if (typed) {
    const match = store.listAllLeases().find((l) => l.lease_id.startsWith(typed));
    if (!match) throw leaseNotFound(typed);
    return match.lease_id;
  }
  const unclaimed = store.listUnclaimedHandoffs(process.cwd());
  if (unclaimed.length === 0) throw new Error(`No unclaimed handoffs found in ${process.cwd()}`);
  if (unclaimed.length > 1) {
    const ids = unclaimed.map((u) => u.lease_id.slice(0, 8)).join(", ");
    throw new Error(
      `Multiple unclaimed handoffs in ${process.cwd()} (${ids}); specify hungry-agents resume <lease-id>`,
    );
  }
  return unclaimed[0]!.lease_id;
}

const RESUME_SESSION_OPTIONS = {
  ...ROUTING_OPTIONS,
  "parent-lease": option("<id>", "Attach as a child of this session"),
  "dry-run": flag("Find the session and write the import; start nothing"),
  ...JSON_FLAG,
};

type ResumeInvocation = Invocation<typeof RESUME_SESSION_OPTIONS>;

/** The session named by --parent-lease, or undefined without one. */
function namedParent({ store, values }: ResumeInvocation, sessionId: string): string | undefined {
  const parentLeaseId = store.expandLeaseId(values["parent-lease"]?.trim() ?? "");
  if (!parentLeaseId) return undefined;
  if (!store.getLease(parentLeaseId)) throw leaseNotFound(parentLeaseId, "Parent lease");
  if (sessionId === parentLeaseId) throw new Error("session-id and --parent-lease cannot be the same lease id");
  return parentLeaseId;
}

/** A stopped session is reopened in place. One that is running, or may be, is left alone and copied. */
function leaseToReopen(previous: LeaseRecord): string | undefined {
  const live = liveProcess(previous);
  if (!live) return previous.lease_id;
  const why = live.sure ? "is still running" : "may still be running";
  note(
    `Session ${previous.lease_id.slice(0, 8)} ${why}, as pid ${live.pid} on ${previous.host}, so this starts a copy under a new lease. ` +
      "Its children and unread messages stay with the original.",
  );
  return undefined;
}

/** Carries the session on where it ran, on the same harness, account and model, unless asked for others. */
function continueSession(
  { config, store, values, cli, tier }: ResumeInvocation,
  located: LocatedProviderSession,
  importContextFile: string,
  attachTo: string | null,
): DispatchOptions {
  const previous = leaseForSession(store, located.sessionId);
  const targetCli = cli ?? located.sourceCli;
  const sameCli = targetCli === located.sourceCli;
  const sessionName = preferredName(located.sourceCli, located.title, previous?.session_name) ?? undefined;
  // Keep the session's own model unless a tier was asked for.
  const model = !values.tier && sameCli ? located.model : undefined;
  return {
    tier: (model && tierForModel(config.accounts, targetCli, model)) || tier,
    cli,
    preferredCli: targetCli,
    importContextFile,
    modelOverride: model ? { cli: targetCli, model, effort: located.effort } : undefined,
    preferredAccountId: sameCli ? (located.accountId ?? undefined) : undefined,
    resumeLeaseId: previous && leaseToReopen(previous),
    parentLeaseId: attachTo ?? undefined,
    attachAsChild: Boolean(attachTo),
    sessionName,
    interactiveSeed: namedPrompt(
      sessionName,
      "Continue where the imported session left off." +
        (attachTo
          ? " You are a child of an orchestration parent: report status and results with MCP post_to_parent or hungry-agents agents post."
          : ""),
    ),
  };
}

async function resumeSession(invocation: ResumeInvocation): Promise<void> {
  const { paths, config, store, values, cli } = invocation;
  const sessionId = invocation.required(0);
  const parentLeaseId = namedParent(invocation, sessionId);
  if (isLikelyHungryLeaseId(sessionId) && store.getLease(sessionId)) {
    note(`"${sessionId}" is a Hungry Agents lease id. For quota handoffs use: hungry-agents resume <lease-id>`);
  }

  // `--cli` picks the harness to start on, not where the session is looked for.
  const located = locateProviderSession(config, paths, sessionId, { cli });
  if (!located) {
    throw new Error(
      `No session "${sessionId}" found across registered accounts (searched opencode, claude, grok, antigravity/agy).`,
    );
  }
  const importFile = writeImportedSessionHandoff(paths, sessionId, buildImportedSessionMarkdown(located));
  const report = {
    session_id: located.sessionId,
    source_cli: located.sourceCli,
    source_account: located.accountId,
    worktree_path: located.worktreePath,
    title: located.title,
    model: located.model ?? null,
    effort: located.effort ?? null,
    import_file: importFile,
    parent_lease_id: parentLeaseId ?? null,
    dry_run: values["dry-run"] === true,
  };
  const progress = values.json ? () => {} : note;
  if (values.json) sayJson(report);
  progress(
    `Located ${located.sourceCli} session ${located.sessionId.slice(0, 12)}…` +
      (located.accountId ? ` (${located.accountId})` : "") +
      (located.worktreePath ? ` @ ${located.worktreePath}` : ""),
  );
  progress(`Wrote transcript import → ${importFile}`);
  if (values["dry-run"]) {
    progress(
      "Dry-run complete (no session started). Omit --dry-run to launch an interactive quota-routed session with this import.",
    );
    return;
  }

  // So that a parent killed outright is not mistaken for a running one.
  store.reapDeadLeases();
  const attachTo = resolveResumeParent(store, located.sessionId, parentLeaseId);
  if (attachTo) progress(`Attaching as a child of ${attachTo.slice(0, 8)}…`);
  if (located.worktreePath && existsSync(located.worktreePath)) {
    process.chdir(located.worktreePath);
    progress(`Working directory → ${located.worktreePath}`);
  }

  const next = continueSession(invocation, located, importFile, attachTo);
  if (next.modelOverride) {
    const { model, effort } = next.modelOverride;
    progress(`Keeping the session's model: ${model}${effort ? ` (${effort} effort)` : ""}`);
  }
  progress(
    `Launching an interactive session, on ${next.preferredCli} if it has quota (it will be asked to read the transcript)…`,
  );
  const res = await runDispatch(next, paths);
  if (values.json) sayJson({ ...report, dispatch: res });
  if (!res.ok) {
    // It launched on some account, so there is at least one attempt.
    const { cli: ranOn, account_id, exit_code } = res.attempts.at(-1)!;
    throw new Error(
      `Failed to open interactive session (last attempt: ${ranOn} account ${account_id}, exit ${exit_code}).`,
    );
  }
}

export const SESSION_COMMANDS: Record<string, Command> = {
  open: command({
    summary: "Pick the best account and open its CLI",
    usage: ["open [--tier <t>] [--cli <c>] [-- <harness args...>]"],
    options: ROUTING_OPTIONS,
    notes: ["Args after -- go to the harness as given. They are not enforced if the session moves to another harness."],
    examples: ["open", "open --cli claude -- --continue"],
    passthrough: true,
    async run({ paths, tier, cli, passthrough }) {
      const res = await runOpen({ tier, cli, extraArgs: passthrough }, paths);
      if (!res.ok) process.exitCode = res.exit_code;
    },
  }),

  dispatch: command({
    summary: "Run work, moving accounts when quota runs out",
    usage: ["dispatch [options] [-- <harness args...>]"],
    options: {
      ...ROUTING_OPTIONS,
      prompt: option("<text>", "Non-interactive when set"),
      "spec-file": option("<path>", "Read the prompt from a file"),
      "resume-lease": option("<id>", "Continue from a prior lease handoff"),
      "max-rollovers": option("<n>", "Most account moves (default: unlimited)"),
      ...JSON_FLAG,
    },
    notes: ["With no prompt, opens an interactive session on the best account."],
    examples: ["dispatch", 'dispatch --tier high --prompt "Fix the failing test"'],
    passthrough: true,
    async run({ paths, values, tier, cli, passthrough }) {
      const res = await runDispatch(
        {
          tier,
          cli,
          prompt: values.prompt,
          specFile: values["spec-file"],
          resumeLeaseId: values["resume-lease"],
          maxRollovers: values["max-rollovers"] ? Number(values["max-rollovers"]) : undefined,
          extraArgs: passthrough,
        },
        paths,
      );
      if (values.json) sayJson(res);
      if (!res.ok) process.exitCode = 1;
    },
  }),

  handoff: command({
    summary: "Hand this session off to another account",
    usage: ["handoff --summary <markdown> [--move]", "handoff --done"],
    options: {
      summary: option("<markdown>", "What is done, what is left and the exact next step"),
      move: flag("Start a new session when this turn ends, on another account if one is free"),
      done: flag("The task is finished: end the session when its quota runs out, rather than move it"),
    },
    notes: ["Run inside a managed session. A session near its limit moves without --move."],
    examples: [
      'handoff --summary "Tests pass; next: open the PR"',
      'handoff --move --summary "Want a fresh account for the migration"',
      "handoff --done",
    ],
    run({ store, values }) {
      const summaryMarkdown = values.summary?.trim();
      if (!summaryMarkdown && !values.done) {
        throw new Error('Say what is left to do: hungry-agents handoff --summary "…", or --done if nothing is');
      }
      const lease = store.getLease(process.env["HUNGRY_AGENTS_LEASE_ID"] ?? "");
      if (!lease) {
        throw new Error(NOT_MANAGED);
      }
      if (!summaryMarkdown || values.done) {
        return say(markFinished(store, lease, { summary: summaryMarkdown, move: values.move }));
      }
      const { handoffPath, next } = writeExplicitHandoff({ store, lease, summaryMarkdown, move: values.move });
      say(`${handoffPath}\n${next}`);
    },
  }),

  handoffs: command({
    summary: "List unclaimed quota-rollover handoffs",
    usage: ["handoffs [--all] [--json]"],
    options: { all: flag("Every directory, not just this one"), ...JSON_FLAG },
    examples: ["handoffs --all"],
    run({ store, values }) {
      const items = store.listUnclaimedHandoffs(values.all ? undefined : process.cwd());
      if (values.json) return sayJson(items);
      if (items.length === 0) {
        say(`No unclaimed per-lease handoffs ${values.all ? "on this machine" : "for current directory"}.`);
      }
      for (const l of items) {
        say(`* lease=${l.lease_id}  from=${l.account_id} (${l.cli}/${l.tier})  state=${l.state}`);
        say(`    worktree: ${l.worktree_path}\n    file:     ${l.handoff_path}`);
      }
    },
  }),

  resume: command({
    summary: "Continue an unclaimed handoff",
    usage: ["resume [<lease-id>] [--tier <t>] [--cli <c>] [--prompt <text>] [--json]"],
    options: {
      ...ROUTING_OPTIONS,
      tier: option(ROUTING_OPTIONS.tier.arg, "Capability tier (default: the handoff's)"),
      prompt: option("<text>", "What to tell the new session"),
      ...JSON_FLAG,
    },
    examples: ["resume", "resume 1a2b3c4d --cli grok"],
    positionals: true,
    async run({ paths, store, values, tier, cli, positionals }) {
      const resumeLeaseId = handoffToResume(store, positionals[0]);
      const res = await runDispatch(
        {
          tier: values.tier ? tier : store.getLease(resumeLeaseId)!.tier,
          cli,
          prompt: values.prompt ?? "Continue the task from the attached quota-rollover handoff.",
          resumeLeaseId,
        },
        paths,
      );
      if (values.json) sayJson(res);
      if (!res.ok) process.exitCode = 1;
    },
  }),

  "resume-session": command({
    summary: "Open any harness's session on an account with quota",
    usage: [
      "resume-session <session-id> [--tier <t>] [--cli <c>] [--parent-lease <id>] [--dry-run] [--json]",
    ],
    options: RESUME_SESSION_OPTIONS,
    examples: ["resume-session 3f9c2a10-77aa-4c1b-9d0e-2b6f1c8e4a55 --dry-run"],
    positionals: true,
    run: resumeSession,
  }),

  which: command({
    summary: "Show which account, env, args and binary a session would use",
    usage: [`which <${HARNESS_IDS.join("|")}> [--tier <t>] [--json]`],
    options: { tier: ROUTING_OPTIONS.tier, ...JSON_FLAG },
    examples: ["which claude --tier high"],
    positionals: true,
    async run(invocation) {
      const { paths, config, store, values, tier } = invocation;
      const cli = parseChoice(invocation.required(0), HARNESS_IDS, "CLI");
      const { chosen } = await routeFresh(invocation, cli);
      const binaryName = HARNESS_BINARY_NAMES[cli];
      const launch = chosen ? previewLaunch(config, store, paths, tier, chosen) : { env: {}, finalArgv: [] };
      const report = {
        cli,
        tier,
        selected_account: chosen?.account_id ?? null,
        injected_env: launch.env,
        injected_args: launch.finalArgv,
        upstream_binary: findBinary(binaryName),
      };
      if (values.json) return sayJson(report);
      say(`CLI resolution for "${cli}" (tier=${tier}):`);
      say(`  1. Account:   ${report.selected_account ?? "NONE"}`);
      say(`  2. Env:       ${JSON.stringify(report.injected_env)}`);
      say(`  3. Args:      ${report.injected_args.join(" ") || "(none)"}`);
      say(`  4. Binary:    ${report.upstream_binary ?? "NOT FOUND"}`);
    },
  }),
};
