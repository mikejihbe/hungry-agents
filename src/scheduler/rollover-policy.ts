import { basename, normalize, resolve } from "node:path";
import { IF_FINISHED } from "../handoff/fallback.js";
import type { DefaultsConfig, LeaseState, WindowEvaluation } from "../types.js";
import type { HookVerdict, LeaseStateTransition, NormalizedHookInput, ThresholdVerdict } from "./rollover-types.js";

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "add",
  "restore",
  "stash",
  "commit",
]);

const GIT_FLAGS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree"]);

function isHandoffFile(targetPath: string | undefined, cwd: string, leaseHandoffFile: string): boolean {
  if (!targetPath) return false;
  if (resolve(cwd, targetPath) === resolve(leaseHandoffFile)) return true;
  const path = normalize(targetPath).replace(/\\/g, "/");
  return (path.includes("/handoffs/") && path.endsWith(".md")) || basename(path).toLowerCase() === "handoff.md";
}

/** Why this shell command may not run while wrapping up, or null when it may. */
export function wrapUpShellObjection(command: string | undefined, allowNoVerify: boolean): string | null {
  if (!command?.trim()) return "empty shell command";
  if (/[`$|<>]|(?<!&)&(?!&)/.test(command)) {
    return "pipes, redirects, backgrounding, and command substitution are disallowed during quota wrap-up";
  }
  const commands = parseShellCommands(command);
  if (commands.length === 0) return "could not parse shell command";
  for (const words of commands) {
    const objection = wrapUpCommandObjection(words, allowNoVerify);
    if (objection) return objection;
  }
  return null;
}

function wrapUpCommandObjection(words: string[], allowNoVerify: boolean): string | null {
  const [program, group, action] = words;
  if (program === "cd" && words.length <= 2) return null;
  if (program === "hungry-agents") {
    if (group === "handoff" || (group === "agents" && (action === "post" || action === "send"))) return null;
  }
  if (program !== "git") {
    return `command "${program}" is blocked at 90% quota; only git status/diff/add/commit/stash and checkpoint_handoff are allowed`;
  }
  let at = 1;
  while (words[at]?.startsWith("-")) at += GIT_FLAGS_WITH_VALUE.has(words[at]!) ? 2 : 1;
  const subcommand = words[at] ?? "";
  if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    return `git subcommand "${subcommand}" is blocked at 90% quota (allowed: ${[...ALLOWED_GIT_SUBCOMMANDS].join(", ")})`;
  }
  const args = words.slice(at + 1);
  if (subcommand === "commit" && !allowNoVerify && (args.includes("--no-verify") || args.includes("-n"))) {
    return "git commit --no-verify is disabled by allow_git_commit_no_verify = false";
  }
  return null;
}

/** The words of each command in a `;`, `&&`, `||` or newline chain, with quotes removed. */
function parseShellCommands(input: string): string[][] {
  const commands: string[][] = [[]];
  let word = "";
  let quote = "";
  const endWord = () => {
    if (word) commands.at(-1)!.push(word);
    word = "";
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === '"' && i + 1 < input.length) word += input[++i]!;
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/[\s;&|]/.test(ch)) {
      endWord();
      if (/[\n;&|]/.test(ch)) commands.push([]);
    } else {
      word += ch;
    }
  }
  endWord();
  return commands.filter((words) => words.length > 0);
}

export function computeWindowThresholds(windows: WindowEvaluation[], defaults: DefaultsConfig): ThresholdVerdict {
  const warnGap = Math.max(0.01, defaults.rollover_watermark - defaults.warn_watermark);
  const abortGap = Math.max(0.0, defaults.hard_abort_watermark - defaults.rollover_watermark);
  const verdict: ThresholdVerdict = {
    maxUtil: 0,
    triggeredHardAbort: false,
    triggeredRollover: false,
    triggeredWarn: false,
    summary: windows.length === 0 ? "unmetered" : "",
  };
  for (const { window_id: id, effective_utilization: used, hard_limit: rolloverAt } of windows) {
    if (used >= verdict.maxUtil) {
      verdict.maxUtil = used;
      verdict.summary = `${id}=${(used * 100).toFixed(1)}%/${(rolloverAt * 100).toFixed(0)}%`;
    }
    verdict.triggeredHardAbort ||= used >= Math.min(0.99, rolloverAt + abortGap);
    verdict.triggeredRollover ||= used >= rolloverAt;
    verdict.triggeredWarn ||= used >= Math.max(0, rolloverAt - warnGap);
  }
  return verdict;
}

export function computeOverageDollarThresholds(spentUsd: number, capUsd: number): ThresholdVerdict {
  const warnAtUsd = Math.max(0, Math.min(capUsd * 0.85, capUsd - 2));
  return {
    maxUtil: capUsd > 0 ? spentUsd / capUsd : 0,
    triggeredWarn: spentUsd >= warnAtUsd,
    triggeredRollover: spentUsd >= capUsd,
    triggeredHardAbort: spentUsd >= capUsd,
    summary: `paid overflow $${spentUsd.toFixed(2)}/$${capUsd.toFixed(2)}`,
  };
}

export function isQuotaSpent(state: LeaseState): boolean {
  return state === "WRAPPING_UP" || state === "ROLLING_OVER";
}

export function resolveLeaseStateTransition(
  leaseState: LeaseState,
  graceRemaining: number,
  thresholds: ThresholdVerdict,
): LeaseStateTransition {
  if (thresholds.triggeredHardAbort || leaseState === "ROLLING_OVER") {
    return { nextState: "ROLLING_OVER", graceRemaining: 0 };
  }
  if (thresholds.triggeredRollover || leaseState === "WRAPPING_UP") {
    return {
      nextState: graceRemaining <= 0 ? "ROLLING_OVER" : "WRAPPING_UP",
      graceRemaining,
    };
  }
  if (thresholds.triggeredWarn || leaseState === "DRAINING") {
    return { nextState: "DRAINING", graceRemaining };
  }
  return { nextState: "ACTIVE", graceRemaining };
}

export function decidePreToolUseVerdict(params: {
  accountId: string;
  handoffTarget: string;
  allowGitNoVerify: boolean;
  input: NormalizedHookInput;
  transition: LeaseStateTransition;
  thresholds: ThresholdVerdict;
}): HookVerdict {
  const { input, transition, thresholds, handoffTarget, accountId } = params;
  const { nextState, graceRemaining } = transition;
  const allowed: HookVerdict = {
    allow: true,
    leaseState: nextState,
    graceRemaining,
    maxUtilization: thresholds.maxUtil,
  };
  if (nextState === "ROLLING_OVER") {
    return {
      ...allowed,
      allow: false,
      graceRemaining: 0,
      reason: `[hungry-agents] Out of quota on ${accountId} (${thresholds.summary}). All tools are now blocked to prevent overage. End your turn now; hungry-agents then saves your handoff (${handoffTarget}) and moves this session to another account. Do not ask the user to exit.`,
    };
  }
  if (nextState === "DRAINING") {
    return {
      ...allowed,
      systemNotice: `[hungry-agents] Warning: ${accountId} reached drain watermark (${thresholds.summary}). Complete your current atomic edit, git add/commit or stash cleanly, call checkpoint_handoff (or write ${handoffTarget}), and end your turn: hungry-agents then moves this session to another account by itself. ${IF_FINISHED} Otherwise do not just stop or ask the user to restart.`,
    };
  }
  if (nextState !== "WRAPPING_UP" || input.category === "self_mcp") return allowed;

  const objection =
    input.category === "shell"
      ? wrapUpShellObjection(input.shellCommand, params.allowGitNoVerify)
      : input.category === "write" && isHandoffFile(input.targetPath, input.cwd, handoffTarget)
        ? null
        : `tool category "${input.category}" is blocked during quota wrap-up`;
  if (objection) {
    return {
      ...allowed,
      allow: false,
      reason: `[hungry-agents] Quota at ceiling on ${accountId} (${thresholds.summary}; ${graceRemaining} wrap-up call(s) remaining). Blocked: ${objection}. Allowed wrap-up actions ONLY: git status/diff/add/commit/stash, checkpoint_handoff MCP tool, or writing ${handoffTarget}.`,
    };
  }
  const callsLeft = Math.max(0, graceRemaining - 1);
  return {
    ...allowed,
    leaseState: callsLeft === 0 ? "ROLLING_OVER" : "WRAPPING_UP",
    graceRemaining: callsLeft,
    systemNotice: `[hungry-agents] Wrap-up call permitted (${callsLeft} remaining on ${accountId}). Finish committing/stashing and call checkpoint_handoff (or write ${handoffTarget}), then stop.`,
  };
}

export function buildPostHookNotice(params: {
  accountId: string;
  handoffTarget: string;
  transition: LeaseStateTransition;
  summary: string;
}): string | undefined {
  const { accountId, handoffTarget, transition, summary } = params;
  switch (transition.nextState) {
    case "DRAINING":
      return `[hungry-agents] Account ${accountId} is draining (${summary}). Wrap up current step, commit/stash, call checkpoint_handoff (or write ${handoffTarget}), and end your turn before 90%: hungry-agents then moves this session to another account by itself. ${IF_FINISHED}`;
    case "WRAPPING_UP":
      return `[hungry-agents] Account ${accountId} reached its rollover limit (${summary}). Only git status/diff/add/commit/stash and checkpoint_handoff / ${handoffTarget} are permitted (${transition.graceRemaining} calls left). End your turn when done; hungry-agents then moves this session to another account. ${IF_FINISHED}`;
    case "ROLLING_OVER":
      return `[hungry-agents] Account ${accountId} is out of quota (${summary}). End your turn now; hungry-agents then moves this session to another account.`;
    default:
      return undefined;
  }
}
