import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFile } from "../files.js";
import { unsignedEnv } from "../harness/account-home.js";
import { buildHeadlessArgs, buildInteractiveArgs, HEADLESS } from "../harness/argv.js";
import { type CandidateEvaluation, CAPABILITY_TIERS, type CapabilityTier, HARNESS_IDS, type HarnessId } from "../types.js";
import type { DistBundlePaths } from "../launch/harness-artifacts.js";
import { IMPORT_CONTEXT_FILE_ENV } from "./import-context.js";

export interface SessionLaunchRequest {
  cli: HarnessId;
  accountId?: string | undefined;
  tier?: CapabilityTier | undefined;
  /** The model the launcher chose with the account. */
  modelChoice?: Pick<CandidateEvaluation, "model_tier" | "model_spec"> | undefined;
  cliArgs: string[];
  /** Present when we built the argv. Raw harness args need to be interpreted. */
  task?: Pick<SessionTask, "promptAt" | "headless"> | undefined;
  resumeLeaseId?: string | undefined;
  parentLeaseId?: string | undefined;
  importContextFile?: string | undefined;
  leaseOutFile?: string | undefined;
  attachAsChild?: boolean | undefined;
  maxRollovers?: number | undefined;
  sessionName?: string | undefined;
}

const LEGACY_ENV = {
  accountId: "HUNGRY_AGENTS_FORCE_ACCOUNT",
  tier: "HUNGRY_AGENTS_TIER",
  resumeLeaseId: "HUNGRY_AGENTS_RESUME_LEASE",
  parentLeaseId: "HUNGRY_AGENTS_PARENT_LEASE_ID",
  importContextFile: IMPORT_CONTEXT_FILE_ENV,
  leaseOutFile: "HUNGRY_AGENTS_LEASE_OUT_FILE",
  attachAsChild: "HUNGRY_AGENTS_ATTACH_CHILD",
  maxRollovers: "HUNGRY_AGENTS_MAX_ROLLOVERS",
  sessionName: "HUNGRY_AGENTS_SESSION_NAME",
} as const;

function sessionEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...parent };
  for (const key of Object.values(LEGACY_ENV)) delete env[key];
  return env;
}

/** A private file keeps the request off the command line and avoids environment size limits. */
export function prepareSessionLaunch(
  bundles: DistBundlePaths,
  request: SessionLaunchRequest,
  parent: NodeJS.ProcessEnv = process.env,
) {
  const dir = mkdtempSync(join(tmpdir(), "ha-launch-"));
  const file = join(dir, "request.json");
  const leaseOutFile = join(dir, "lease");
  const cleanup = () => removeFile(dir);
  try {
    writeFileSync(file, JSON.stringify({ ...request, maxRollovers: Number.isFinite(request.maxRollovers) ? request.maxRollovers : undefined, leaseOutFile }), { mode: 0o600 });
  } catch (err) {
    cleanup();
    throw err;
  }
  return { argv: [bundles.sessionMjs, "--launch-request", file], env: sessionEnv(unsignedEnv(parent)), leaseOutFile, cleanup };
}

function validArgs(args: unknown): args is string[] {
  return Array.isArray(args) && args.every((arg) => typeof arg === "string");
}

function validTask(task: unknown, args: string[]): boolean {
  if (task === undefined) return true;
  if (!task || typeof task !== "object") return false;
  const { promptAt, headless } = task as Record<string, unknown>;
  return typeof headless === "boolean" && typeof promptAt === "number" &&
    Number.isInteger(promptAt) && promptAt >= -1 && promptAt < args.length;
}

function validModelChoice(choice: unknown): boolean {
  if (choice === undefined) return true;
  if (!choice || typeof choice !== "object") return false;
  const { model_tier: tier, model_spec: spec } = choice as Record<string, unknown>;
  return (tier === undefined || CAPABILITY_TIERS.some((t) => t === tier)) && Boolean(spec) && typeof spec === "object";
}

function validOptions(req: Record<string, unknown>): boolean {
  const { accountId, resumeLeaseId, parentLeaseId, importContextFile, leaseOutFile, sessionName, attachAsChild, maxRollovers } = req;
  const texts = [accountId, resumeLeaseId, parentLeaseId, importContextFile, leaseOutFile, sessionName];
  return texts.every((value) => value === undefined || typeof value === "string")
    && (attachAsChild === undefined || typeof attachAsChild === "boolean")
    && (maxRollovers === undefined || Number.isFinite(maxRollovers));
}

function readRequestFile(file: string): SessionLaunchRequest {
  const json: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!json || typeof json !== "object") throw new Error("Invalid session launch request");
  const req = json as Record<string, unknown>;
  const { cli, tier, cliArgs, task } = req;
  if (!HARNESS_IDS.some((id) => id === cli) || (tier !== undefined && !CAPABILITY_TIERS.some((t) => t === tier))
    || !validArgs(cliArgs) || !validTask(task, cliArgs) || !validOptions(req) || !validModelChoice(req["modelChoice"])) {
    throw new Error("Invalid session launch request");
  }
  return req as unknown as SessionLaunchRequest;
}

/** Direct calls to session.mjs still accept the original argv and environment. */
function readRawLaunch([flag, id, dashes, ...cliArgs]: string[], env: NodeJS.ProcessEnv): SessionLaunchRequest {
  const cli = HARNESS_IDS.find((known) => known === id);
  if (flag !== "--cli" || !cli || dashes !== "--") {
    throw new Error(`Usage: session.mjs --cli <${HARNESS_IDS.join("|")}> -- [args]. Run "hungry-agents open" instead`);
  }
  return {
    cli,
    cliArgs,
    accountId: env[LEGACY_ENV.accountId],
    tier: CAPABILITY_TIERS.find((tier) => tier === env[LEGACY_ENV.tier]),
    resumeLeaseId: env[LEGACY_ENV.resumeLeaseId],
    parentLeaseId: env[LEGACY_ENV.parentLeaseId],
    importContextFile: env[LEGACY_ENV.importContextFile],
    leaseOutFile: env[LEGACY_ENV.leaseOutFile],
    attachAsChild: Boolean(env[LEGACY_ENV.attachAsChild]),
    maxRollovers: Number(env[LEGACY_ENV.maxRollovers] ?? Infinity),
    sessionName: env[LEGACY_ENV.sessionName],
  };
}

export function readSessionLaunch(argv: string[], parent: NodeJS.ProcessEnv = process.env) {
  const [flag, file, ...rest] = argv;
  const request = flag === "--launch-request" && file && rest.length === 0
    ? readRequestFile(file)
    : readRawLaunch(argv, parent);
  return { request, env: sessionEnv(parent), task: readSessionTask(request.cli, request.cliArgs, request.task) };
}

/** Keep the prompt position when we build argv, even when two arguments have the same text. */
export function sessionPromptArgs(
  cli: HarnessId,
  prompt: string,
  { headless, extraArgs = [], leadingArgs = [] }: { headless: boolean; extraArgs?: string[]; leadingArgs?: string[] },
): Pick<SessionLaunchRequest, "cliArgs" | "task"> {
  const seeded = headless ? buildHeadlessArgs(cli, prompt, extraArgs) : buildInteractiveArgs(cli, prompt);
  const cliArgs = [...leadingArgs, ...seeded, ...(headless ? [] : extraArgs)];
  if (!prompt && extraArgs.length) return { cliArgs };
  const promptAt = prompt ? leadingArgs.length + seeded.length - 1 : -1;
  const runArgs = cliArgs.filter((_, at) => at !== promptAt);
  return { cliArgs, task: { promptAt, headless: runsHeadless(cli, runArgs) } };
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

interface IndexedArg {
  arg: string;
  at: number;
}

/** `-s` reopens a session on opencode only; elsewhere it means something else. */
function hasResumeValue(cli: HarnessId, arg: string): boolean {
  return RESUME_VALUE_FLAGS.has(arg) || (cli === "opencode" && arg === "-s");
}

function withoutResumeFlags(cli: HarnessId, args: IndexedArg[], promptAt?: number): IndexedArg[] {
  const kept: IndexedArg[] = [];
  for (let i = 0; i < args.length; i++) {
    const entry = args[i]!;
    const { arg, at } = entry;
    if (at === promptAt) kept.push(entry);
    else if (hasResumeValue(cli, arg)) {
      const next = args[i + 1];
      if (next && next.at !== promptAt && isWord(next.arg)) i++;
    } else if (!RESUME_FLAGS.has(arg) && !/^--(resume|conversation|session)=/.test(arg)) {
      kept.push(entry);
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

function lastPromptCandidate(cli: HarnessId, args: string[]): number {
  // A trailing bare print switch can follow the positional prompt.
  const barePrint = (cli === "claude" || cli === "cursor") && /^(?:-p|--print)$/.test(args.at(-1) ?? "");
  return args.length - (barePrint ? 2 : 1);
}

function findPrompt(cli: HarnessId, args: string[]): number {
  const flagAt = args.findIndex((a) => PROMPT_FLAGS.includes(a));
  if (flagAt !== -1 && isWord(args[flagAt + 1])) return flagAt + 1;
  if (PROMPT_FIRST.includes(cli) && isWord(args[0])) return 0;
  const last = lastPromptCandidate(cli, args);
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
function codexArgs(args: IndexedArg[], promptAt?: number): IndexedArg[] {
  const at = args.findIndex((entry) => entry.at !== promptAt && (entry.arg === "resume" || entry.arg === "fork"));
  if (at !== -1) {
    const next = args[at + 1];
    const named = next && next.at !== promptAt && !next.arg.startsWith("-");
    args.splice(at, named ? 2 : 1);
  }
  return args.filter((entry) => entry.at === promptAt || entry.arg !== "--last");
}

function codexPrompt(args: string[]): number {
  // The last bare word: we put the prompt first, and a caller usually puts it last.
  return args.findLastIndex((arg, i) => !/^(-|exec$|e$)/.test(arg) && !CODEX_VALUE_FLAGS.has(args[i - 1] ?? ""));
}

function runsHeadless(cli: HarnessId, args: string[]): boolean {
  if (cli === "codex") return args.includes(HEADLESS.codex!);
  if (cli === "opencode") return args[0] === HEADLESS.opencode;
  return args.includes("-p") || args.includes("--print");
}

export function readSessionTask(cli: HarnessId, args: string[], task?: SessionLaunchRequest["task"]): SessionTask {
  const promptAt = task?.promptAt;
  const indexed = args.map((arg, at) => ({ arg, at }));
  const kept = cli === "codex" ? codexArgs(indexed, promptAt) : withoutResumeFlags(cli, indexed, promptAt);
  const reopened = kept.map(({ arg }) => arg);
  const original = promptAt === undefined
    ? (cli === "codex" ? codexPrompt(reopened) : findPrompt(cli, reopened))
    : kept.findIndex(({ at }) => at === promptAt);
  const headless = task?.headless ?? runsHeadless(cli, reopened);
  return { cli, args: reopened, headless, promptAt: original };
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

