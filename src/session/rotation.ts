import { existsSync, readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { buildHeadlessArgs, buildInteractiveArgs, HEADLESS } from "../harness/argv.js";
import { preferredName } from "../harness/session-name.js";
import { withAgentsStore } from "../orchestration/db.js";
import { resolveRootLeaseId } from "../orchestration/root-lease.js";
import type { HungryPaths } from "../paths.js";
import { isQuotaSpent } from "../scheduler/rollover-policy.js";
import { FsStateStore } from "../state/fs-store.js";
import { livePid, type LiveProcess, liveProcess, machineId, startOf } from "../state/processes.js";
import type {
    CandidateEvaluation,
    CapabilityTier,
    HarnessId,
    HungryConfig,
    LeaseRecord,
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
/** A spent or handed-off session that has gone this long without a hook is stuck. */
const IDLE_MS = 5 * 60_000;
/** How long an account we just left stays out, whatever its meter says. */
const LEFT_ACCOUNT_HOLD_MS = 15 * 60_000;

/**
 * Whether this account's stint left a handoff. The file counts however it was
 * written: agents may write it directly instead of calling checkpoint_handoff.
 */
export function hasFreshHandoff(lease: LeaseRecord, handoffFile: string): boolean {
  const path = lease.handoff_path ?? handoffFile;
  return existsSync(path) && statSync(path).mtimeMs >= lease.started_at_ms;
}

/** Whether the agent asked to move, or left a handoff on a draining account. */
export function isHandedOff(lease: LeaseRecord, handoffFile: string): boolean {
  if (lease.move_requested) return true;
  return !lease.finished && lease.state === "DRAINING" && hasFreshHandoff(lease, handoffFile);
}

/** Whether a running harness should be stopped, so that the session can move, or end if its task is finished. */
export function isRotationDue(lease: LeaseRecord, nowMs: number, handoffFile: string): boolean {
  if (!isQuotaSpent(lease.state) && !isHandedOff(lease, handoffFile)) return false;
  const ended = lease.turn_ended_at_ms;
  if (ended) return nowMs - ended >= SETTLE_MS;
  // An interrupted turn never says that it ended.
  return nowMs - lease.heartbeat_at_ms >= IDLE_MS;
}

/** A child that has reported, and been given nothing since, has nothing to carry over. */
export function hasReported(paths: HungryPaths, leaseId: string): boolean {
  return withAgentsStore(paths, (agents) => agents.hasCurrentResult(leaseId));
}

/** Whether the session has nothing to carry over: a child has reported, or a root has said so. */
export function isFinished(paths: HungryPaths, lease: LeaseRecord): boolean {
  return lease.finished === true || hasReported(paths, lease.lease_id);
}

/** Whether a spent or handed-off session has something to carry over to another account. */
export function hasWorkLeft(store: FsStateStore, lease: LeaseRecord): boolean {
  return lease.move_requested === true || !isFinished(store.paths, lease);
}

/**
 * Whether this session goes on from another account. Its harness is about to be
 * stopped, and whatever that is told now is lost with it.
 */
export function isMoving(store: FsStateStore, lease: LeaseRecord): boolean {
  if (lease.between_accounts) return true;
  if (!isQuotaSpent(lease.state) && !isHandedOff(lease, store.handoffFilePath(lease.lease_id))) return false;
  return hasWorkLeft(store, lease);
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

function withoutResumeFlags(cli: HarnessId, args: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // `-s` reopens a session on opencode only; elsewhere it means something else.
    if (RESUME_VALUE_FLAGS.has(arg) || (cli === "opencode" && arg === "-s")) {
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

/**
 * Flags that take no value, so the word after one can be the prompt. A flag
 * missing here is taken to have one. Codex lists the others instead.
 */
const VALUELESS_FLAGS: Partial<Record<HarnessId, readonly string[]>> = {
  claude: [
    "-p", "--print", "--verbose", "--debug", "--bare", "--brief", "--chrome", "--no-chrome", "--ide",
    "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--disable-slash-commands",
    "--strict-mcp-config", "--fork-session", "--no-session-persistence", "--include-partial-messages",
    "--include-hook-events", "--safe-mode", "--restricted", "--exclude-dynamic-system-prompt-sections",
  ],
  grok: [
    "--always-approve", "--debug", "--disable-web-search", "--fork-session", "--minimal", "--no-memory",
    "--no-plan", "--no-subagents", "--no-alt-screen", "--fullscreen", "--verbatim",
  ],
  agy: ["--dangerously-skip-permissions", "--sandbox", "--disable-slash-commands", "--new-project"],
  opencode: ["--auto", "--standalone", "--print-logs"],
  cursor: ["-p", "--print", "-f", "--force", "--yolo", "--auto-review", "--approve-mcps", "--trust", "--plan"],
};

const isWord = (arg: string | undefined): boolean => Boolean(arg) && !arg!.startsWith("-");

/** Whether the flag before a word claims it as its value. */
function takesNext(cli: HarnessId, flag: string | undefined): boolean {
  return Boolean(flag?.startsWith("-")) && !flag!.includes("=") && !VALUELESS_FLAGS[cli]?.includes(flag!);
}

function findPrompt(cli: HarnessId, args: string[]): number {
  const flagAt = args.findIndex((a) => PROMPT_FLAGS.includes(a));
  if (flagAt !== -1) {
    // Claude's and cursor's `-p` take no value: a flag there is just the next flag.
    if (isWord(args[flagAt + 1])) return flagAt + 1;
  }
  if (PROMPT_FIRST.includes(cli) && isWord(args[0])) return 0;
  // A trailing bare print switch can follow the positional prompt.
  const barePrint = (cli === "claude" || cli === "cursor") && /^(?:-p|--print)$/.test(args.at(-1) ?? "");
  const last = args.length - (barePrint ? 2 : 1);
  // opencode's first word is a subcommand or folder.
  if (cli === "agy" || !isWord(args[last]) || takesNext(cli, args[last - 1])) return -1;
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
  // The last bare word: we put the prompt first, and a caller usually puts it last.
  const promptAt = reopened.findLastIndex(
    (a, i) => !/^(-|exec$|e$)/.test(a) && !CODEX_VALUE_FLAGS.has(reopened[i - 1] ?? ""),
  );
  return { cli: "codex", args: reopened, headless: reopened.includes(HEADLESS.codex!), promptAt };
}

export function readSessionTask(cli: HarnessId, args: string[]): SessionTask {
  if (cli === "codex") return codexTask(args);
  const kept = withoutResumeFlags(cli, args);
  const headless = cli === "opencode" ? kept[0] === HEADLESS.opencode : kept.includes("-p") || kept.includes("--print");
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
  if (at === promptAt) return true;
  // On codex `-p` names a profile and `-i` an image, which are the caller's to hear about.
  if (cli === "codex") return arg === HEADLESS.codex;
  return PROMPT_FLAGS.includes(arg) || (cli === "opencode" && at === 0 && arg === HEADLESS.opencode);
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

/** Best effort: the old harness's transcript, as a file the next one can read, and its name. */
export function exportSession(
  config: HungryConfig,
  paths: HungryPaths,
  lease: LeaseRecord,
): { transcript: string | null; name: string | undefined } {
  let transcript: string | null = null;
  let shown: string | null = null;
  try {
    const located = lease.harness_session_id
      ? locateProviderSession(config, paths, lease.harness_session_id, { cli: lease.cli, cliFirst: true })
      : null;
    if (located) {
      shown = located.title;
      transcript = writeImportedSessionHandoff(paths, located.sessionId, buildImportedSessionMarkdown(located));
    }
  } catch {
    // The handoff file still carries the task on.
  }
  return { transcript, name: preferredName(lease.cli, shown, lease.session_name) ?? undefined };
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
  to: Pick<CandidateEvaluation, "account_id" | "cli" | "model_spec">,
  graceCalls: number,
): LeaseRecord | null {
  return store.updateLease(leaseId, (l) => {
    // Burn already spent stays charged to the account that spent it.
    for (const turn of l.turns) turn.account_id ??= l.account_id;
    const now = Date.now();
    l.account_id = to.account_id;
    l.cli = to.cli;
    l.model_id = to.model_spec.model ?? null;
    delete l.model_tier;
    l.state = "ACTIVE";
    l.grace_remaining = graceCalls;
    l.started_at_ms = now;
    l.heartbeat_at_ms = now;
    l.handoff_path = null;
    l.between_accounts = false;
    delete l.turn_ended_at_ms;
    delete l.move_requested;
    delete l.finished;
    delete l.handoff_nudged;
    delete l.notified_state;
    // Kept, so `resume-session <old id>` still finds this lease.
    if (l.harness_session_id) l.earlier_session_ids = [...(l.earlier_session_ids ?? []), l.harness_session_id];
    delete l.harness_session_id;
  });
}

/** The process a resumed session runs in, and the parent it was asked to move under, if any. */
interface ResumeRun {
  tier: CapabilityTier;
  pid: number;
  worktree_path: string;
  grace_remaining: number;
  parent_lease_id?: string | undefined;
}

function cannotResume(lease: LeaseRecord, { pid, sure }: LiveProcess): string {
  const id = lease.lease_id.slice(0, 8);
  if (!sure) {
    return `Cannot tell whether session ${id} is still running, as pid ${pid} on ${lease.host}. If that process is the session, end it, then resume again. Otherwise start a copy: hungry-agents resume-session ${lease.harness_session_id ?? "<session-id>"}`;
  }
  if (pid !== lease.pid) return `The CLI of session ${id} is still running, as pid ${pid}. End it, then resume again.`;
  return `Session ${id} is still running, so there is nothing to resume. To move it, run \`hungry-agents handoff --move\` inside it.`;
}

/**
 * Reopens a stopped session under its own lease, as a move does, so it keeps its
 * place in the tree. The check and the claim share the lock: of two resumes, one wins.
 */
export function reopenLease(
  store: FsStateStore,
  leaseId: string,
  to: Parameters<typeof moveLease>[2],
  { grace_remaining, parent_lease_id, ...run }: ResumeRun,
): LeaseRecord {
  const owner = { pid_started: startOf(run.pid), host: hostname(), machine: machineId() };
  const reopened = store.updateLease(leaseId, (l) => {
    const live = liveProcess(l);
    if (live) throw new Error(cannotResume(l, live));
    Object.assign(l, run, owner, { state: "ACTIVE", ended_at_ms: null, exit_code: null });
    delete l.harness;
    if (parent_lease_id) l.parent_lease_id = parent_lease_id;
    delete l.left_accounts;
    delete l.window_name;
    delete l.rex_block;
  });
  if (!reopened) throw new Error(`Lease "${leaseId}" no longer exists. See \`hungry-agents handoffs\`.`);
  moveLease(store, leaseId, to, grace_remaining);
  // It opens at an idle prompt, unless a hook says that a turn is running.
  return store.updateLease(leaseId, (l) => {
    l.turn_ended_at_ms = Date.now();
  })!;
}

const isUp = (lease: LeaseRecord): boolean => lease.state !== "EXITED" && livePid(lease) !== undefined;

/**
 * Tells children still at work that their parent is back. A reported child is
 * left alone, since mail from a parent reopens its task.
 */
function tellChildren(store: FsStateStore, parentId: string): void {
  const waiting = store
    .listAllLeases()
    .filter((l) => l.parent_lease_id === parentId && isUp(l) && !hasReported(store.paths, l.lease_id));
  withAgentsStore(store.paths, (agents) => {
    for (const child of waiting) {
      agents.insertMessage({
        root_lease_id: resolveRootLeaseId(store, parentId) ?? parentId,
        from_lease_id: parentId,
        to_lease_id: child.lease_id,
        kind: "status",
        deliver: "hook",
        body: `Your parent session ${parentId.slice(0, 8)} is running again and can reply. What you posted to it while it was stopped reaches it now.`,
      });
    }
  });
}

/**
 * Tells the sessions around a resumed one: its parent that it is back, its
 * children the same, and the session itself where it stands.
 */
export function announceResume(store: FsStateStore, lease: LeaseRecord): void {
  tellChildren(store, lease.lease_id);
  const parentId = lease.parent_lease_id;
  if (!parentId) return;
  const parent = store.getLease(parentId);
  const up = parent && isUp(parent);
  store.updateLease(lease.lease_id, (l) => {
    l.pending_notice = up
      ? `[hungry-agents] You have been resumed as a child of session ${parentId.slice(0, 8)}. Report status and results with post_to_parent or \`hungry-agents agents post\`.`
      : `[hungry-agents] You have been resumed, but your parent session ${parentId.slice(0, 8)} is not running. Do not wait for replies. ` +
        (parent
          ? "What you post to it is kept, and delivered if it is resumed."
          : "Its record is gone, so nothing you post will be delivered; give your result to the user.");
  });
  notifyParent(store.paths, lease.lease_id, "Resumed after stopping, under the same lease id.");
}
