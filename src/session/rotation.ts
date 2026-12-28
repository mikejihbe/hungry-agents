import { existsSync, readFileSync, statSync } from "node:fs";
import { buildHeadlessArgs, buildInteractiveArgs } from "../harness/argv.js";
import { withAgentsStore } from "../orchestration/db.js";
import type { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import type {
    CandidateEvaluation,
    HarnessId,
    HungryConfig,
    LeaseRecord,
    LeaseState,
} from "../types.js";
import {
  buildImportedSessionMarkdown,
  locateProviderSession,
  writeImportedSessionHandoff,
} from "./cross-provider-resume.js";

/** A launch or session that ended because no account had quota for it. */
export const EXIT_QUOTA_ROLLOVER = 75;

/** Gives a Stop hook time to continue the turn before we call it over. */
const SETTLE_MS = 3_000;
/** A spent session that has gone this long without a hook is stuck. */
const IDLE_MS = 5 * 60_000;
/** How long an account we just left stays out, whatever its meter says. */
const LEFT_ACCOUNT_HOLD_MS = 15 * 60_000;

export function isQuotaSpent(state: LeaseState): boolean {
  return state === "WRAPPING_UP" || state === "ROLLING_OVER";
}

/**
 * Whether this account's stint left a handoff. The file counts however it was
 * written: agents may write it directly instead of calling checkpoint_handoff.
 */
export function hasFreshHandoff(lease: LeaseRecord, handoffFile: string): boolean {
  const path = lease.handoff_path ?? handoffFile;
  return existsSync(path) && statSync(path).mtimeMs >= lease.started_at_ms;
}

/** Whether a running harness should be stopped so the session can move. */
export function isRotationDue(lease: LeaseRecord, nowMs: number, handoffFile: string): boolean {
  const spent = isQuotaSpent(lease.state);
  const handedOff =
    lease.move_requested === true ||
    (lease.state === "DRAINING" && hasFreshHandoff(lease, handoffFile));
  if (!spent && !handedOff) return false;
  const ended = lease.turn_ended_at_ms;
  if (ended) return nowMs - ended >= SETTLE_MS;
  return spent && nowMs - lease.heartbeat_at_ms >= IDLE_MS;
}

/** A child that has reported, and been given nothing since, has nothing to carry over. */
export function hasReported(paths: HungryPaths, leaseId: string): boolean {
  return withAgentsStore(paths, (agents) => agents.hasCurrentResult(leaseId));
}

export function notifyParent(paths: HungryPaths, leaseId: string, body: string): void {
  withAgentsStore(paths, (agents) => {
    const spawn = agents.getSpawnByChild(leaseId);
    if (!spawn) return;
    agents.insertMessage({
      root_lease_id: spawn.root_lease_id,
      from_lease_id: leaseId,
      to_lease_id: spawn.parent_lease_id,
      kind: "status",
      deliver: "hook",
      body,
    });
  });
}

export interface SessionTask {
  cli: HarnessId;
  args: string[];
  headless: boolean;
  /** Index of the prompt in `args`, or -1 for a session started without one. */
  promptAt: number;
}

/** Flags that reopen a conversation the next account does not have. */
const RESUME_FLAGS = new Set(["-c", "--continue"]);
const RESUME_VALUE_FLAGS = new Set(["-r", "--resume", "--conversation", "--session"]);

function withoutResumeFlags(args: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (RESUME_VALUE_FLAGS.has(arg)) {
      if (args[i + 1] && !args[i + 1]!.startsWith("-")) i++;
    } else if (!RESUME_FLAGS.has(arg) && !/^--(resume|conversation|session)=/.test(arg)) {
      kept.push(arg);
    }
  }
  return kept;
}

/** Harnesses that take an interactive prompt as their first argument. */
const PROMPT_FIRST: readonly HarnessId[] = ["claude", "grok", "cursor"];

const PROMPT_FLAGS = ["-p", "--print", "-i", "--prompt"];

function findPrompt(cli: HarnessId, args: string[]): number {
  const flagAt = args.findIndex((a) => PROMPT_FLAGS.includes(a));
  if (flagAt !== -1) return args[flagAt + 1] === undefined ? -1 : flagAt + 1;
  const isWord = (at: number) => Boolean(args[at]) && !args[at]!.startsWith("-");
  if (PROMPT_FIRST.includes(cli) && isWord(0)) return 0;
  const last = args.length - 1;
  // A word after a flag is taken for its value, and opencode's first is a subcommand or folder.
  if (cli === "agy" || last < 0 || args[last]!.startsWith("-") || args[last - 1]?.startsWith("-")) return -1;
  return cli === "opencode" && last === 0 ? -1 : last;
}

/** Codex flags that take a value, so the word after one is not the prompt. */
const CODEX_VALUE_FLAGS = new Set([
  "-c", "--config", "-m", "--model", "-s", "--sandbox", "-a", "--ask-for-approval", "-p", "--profile",
  "-C", "--cd", "-i", "--image", "-o", "--output-last-message", "--add-dir", "--enable", "--disable",
  "--effort", "--color", "--output-schema",
]);

/** `resume <id>` and `fork <id>` reopen a conversation the next account does not have. */
function codexTask(args: string[]): SessionTask {
  const kept = [...args];
  const at = kept.findIndex((a) => a === "resume" || a === "fork");
  if (at !== -1) {
    const named = kept[at + 1] !== undefined && !kept[at + 1]!.startsWith("-");
    kept.splice(at, named ? 2 : 1);
  }
  const reopened = kept.filter((a) => a !== "--last");
  const last = reopened.length - 1;
  const positional =
    last >= 0 && !/^(-|exec$|e$)/.test(reopened[last]!) && !CODEX_VALUE_FLAGS.has(reopened[last - 1] ?? "");
  return { cli: "codex", args: reopened, headless: reopened.includes("exec"), promptAt: positional ? last : -1 };
}

export function readSessionTask(cli: HarnessId, args: string[]): SessionTask {
  if (cli === "codex") return codexTask(args);
  const kept = withoutResumeFlags(args);
  const headless = cli === "opencode" ? kept[0] === "run" : kept.includes("-p") || kept.includes("--print");
  return { cli, args: kept, headless, promptAt: findPrompt(cli, kept) };
}

/** Argv that carries `task` on with `prompt`, on the same harness or another. */
export function rotatedArgs(
  task: SessionTask,
  cli: HarnessId,
  prompt: string,
): string[] {
  if (cli !== task.cli) {
    return task.headless
      ? buildHeadlessArgs(cli, prompt)
      : buildInteractiveArgs(cli, prompt);
  }
  if (task.promptAt !== -1) {
    return task.args.map((a, i) => (i === task.promptAt ? prompt : a));
  }
  return [...task.args, ...buildInteractiveArgs(cli, prompt)];
}

/** Whether the argument is the prompt, or only says to run it. The next harness has its own way to. */
function isPromptOrRun({ cli, args, promptAt }: SessionTask, at: number): boolean {
  const arg = args[at]!;
  if (at === promptAt || PROMPT_FLAGS.includes(arg)) return true;
  return cli === "opencode" ? at === 0 && arg === "run" : cli === "codex" && arg === "exec";
}

/**
 * The caller's flags that a move to `cli` leaves behind. They are not translated,
 * so any limit they set is no longer enforced.
 */
export function droppedFlags(task: SessionTask, cli: HarnessId): string[] {
  if (cli === task.cli) return [];
  const flags: string[] = [];
  for (let i = 0; i < task.args.length; i++) {
    const arg = task.args[i]!;
    if (isPromptOrRun(task, i)) continue;
    // The new account brings its own model.
    if (["--model", "-m", "--effort"].includes(arg)) i++;
    else if (!/^--(model|effort)=/.test(arg)) flags.push(arg);
  }
  return flags;
}

/** Tells the next harness what the last one was started with. */
export function withDroppedFlags(prompt: string, task: SessionTask, cli: HarnessId): string {
  const flags = droppedFlags(task, cli);
  if (flags.length === 0) return prompt;
  return `${prompt}\n\n## Flags not carried over\n\nThis session was started on ${task.cli} with \`${flags.join(" ")}\`. They do not apply on ${cli}, and nothing enforces them. If they were meant to limit what you do, keep to that limit yourself.`;
}

export function rotationPrompt(
  task: SessionTask,
  handoffPath: string | null,
  transcriptPath: string | null,
  spent: boolean,
): string {
  const parts = [
    spent
      ? "Continue this task. The session ran out of quota on its previous account and has been moved to this one."
      : "Continue this task. The session handed off before its account reached the limit, and this is the new session. Any request to rotate or move has been carried out: do not move again unless asked anew. If the handoff says nothing is left to do, say so and wait.",
  ];
  const original = task.args[task.promptAt];
  if (original) parts.push(`## Original task\n\n${original}`);
  if (transcriptPath) {
    parts.push(
      `The previous transcript is at ${transcriptPath}. Read it before doing anything else, starting from the end if it is long.`,
    );
  }
  if (handoffPath && existsSync(handoffPath)) {
    parts.push(
      `## Handoff (\`${handoffPath}\`)\n\n${readFileSync(handoffPath, "utf8").trim()}`,
    );
  }
  return parts.join("\n\n");
}

/** Best effort: the old harness's transcript, as a file the next one can read. */
export function exportTranscript(
  config: HungryConfig,
  paths: HungryPaths,
  lease: LeaseRecord,
): string | null {
  if (!lease.harness_session_id) return null;
  try {
    const located = locateProviderSession(config, paths, lease.harness_session_id, {
      cli: lease.cli,
    });
    if (!located) return null;
    return writeImportedSessionHandoff(
      paths,
      lease.harness_session_id,
      buildImportedSessionMarkdown(located),
    );
  } catch {
    return null;
  }
}

/**
 * Where a move the agent asked for goes: another free account if there is one,
 * otherwise a new session on the same one. It never waits, since the account
 * it is on still works.
 */
export function pickRequestedMove(
  candidates: CandidateEvaluation[],
  current: LeaseRecord,
  held: Map<string, number>,
  nowMs: number = Date.now(),
): CandidateEvaluation | null {
  const others = candidates.filter(
    (c) =>
      c.eligible &&
      c.account_id !== current.account_id &&
      (held.get(c.account_id) ?? 0) <= nowMs,
  );
  return (
    others.find((c) => c.cli === current.cli) ??
    others[0] ??
    candidates.find((c) => c.account_id === current.account_id) ??
    null
  );
}

export function heldAccounts(lease: LeaseRecord): Map<string, number> {
  return new Map(
    (lease.left_accounts ?? []).map((l) => [
      l.account_id,
      l.at_ms + LEFT_ACCOUNT_HOLD_MS,
    ]),
  );
}

/** Marks the session as between accounts: it holds no account while it waits. */
export function leaveAccount(store: FsStateStore, leaseId: string): LeaseRecord | null {
  return store.updateLease(leaseId, (l) => {
    l.left_accounts = [
      ...(l.left_accounts ?? []).filter((a) => a.account_id !== l.account_id),
      { account_id: l.account_id, at_ms: Date.now() },
    ];
    l.between_accounts = true;
  });
}

/**
 * Moves the lease to a new account. The id stays, so the parent, running
 * children and unread messages all still find this session.
 */
export function moveLease(
  store: FsStateStore,
  leaseId: string,
  to: CandidateEvaluation,
  graceCalls: number,
): LeaseRecord | null {
  return store.updateLease(leaseId, (l) => {
    // Burn already spent stays charged to the account that spent it.
    for (const turn of l.turns) turn.account_id ??= l.account_id;
    const now = Date.now();
    l.account_id = to.account_id;
    l.cli = to.cli;
    l.model_id = to.model_spec.model ?? null;
    l.state = "ACTIVE";
    l.grace_remaining = graceCalls;
    l.started_at_ms = now;
    l.heartbeat_at_ms = now;
    l.handoff_path = null;
    l.between_accounts = false;
    delete l.turn_ended_at_ms;
    delete l.move_requested;
    delete l.handoff_nudged;
    delete l.notified_state;
    delete l.harness_session_id;
  });
}
