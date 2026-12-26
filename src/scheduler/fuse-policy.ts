import { basename, normalize, resolve } from "node:path";
import { overageSpendFuseUsd, overageSpendWarnUsd } from "../overage/classify.js";
import { DefaultsConfig, LeaseState, WindowEvaluation } from "../types.js";
import {
  HookVerdict,
  LeaseStateTransition,
  NormalizedHookInput,
  NormalizedToolCategory,
  ThresholdVerdict,
} from "./fuse-types.js";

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

export function isAllowedHandoffTargetPath(
  targetPath: string | undefined,
  cwd: string,
  expectedLeaseHandoffFile: string,
): boolean {
  if (!targetPath) return false;
  const resolvedTarget = resolve(cwd, targetPath);
  if (resolvedTarget === resolve(expectedLeaseHandoffFile)) {
    return true;
  }
  const norm = normalize(targetPath).replace(/\\/g, "/");
  return (
    norm.includes("/handoffs/") && norm.endsWith(".md") ||
    basename(norm).toLowerCase() === "handoff.md"
  );
}

export function isSafeWrapUpShellCommand(
  command: string | undefined,
  allowNoVerify: boolean,
): { ok: boolean; reason?: string } {
  if (!command || command.trim() === "") {
    return { ok: false, reason: "empty shell command" };
  }

  if (/[`$|<>]|(?<!&)&(?!&)/.test(command)) {
    return {
      ok: false,
      reason:
        "pipes, redirects, backgrounding, and command substitution are disallowed during quota wrap-up",
    };
  }

  const segments = splitShellChain(command);
  if (segments.length === 0) {
    return { ok: false, reason: "could not parse shell command" };
  }

  for (const rawSeg of segments) {
    const tokens = tokenizeShellWords(rawSeg);
    if (tokens.length === 0) continue;

    if (tokens[0] === "cd" && tokens.length <= 2) {
      continue;
    }

    if (
      tokens[0] === "hungry-agents" &&
      (tokens[1] === "handoff" ||
        (tokens[1] === "agents" &&
          (tokens[2] === "post" || tokens[2] === "send")))
    ) {
      continue;
    }

    if (tokens[0] !== "git") {
      return {
        ok: false,
        reason: `command "${tokens[0]}" is blocked at 90% quota; only git status/diff/add/commit/stash and checkpoint_handoff are allowed`,
      };
    }

    let idx = 1;
    while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
      const flag = tokens[idx]!;
      if (
        flag === "-C" ||
        flag === "-c" ||
        flag === "--git-dir" ||
        flag === "--work-tree"
      ) {
        idx += 2;
      } else {
        idx += 1;
      }
    }

    const subcmd = tokens[idx];
    if (!subcmd || !ALLOWED_GIT_SUBCOMMANDS.has(subcmd)) {
      return {
        ok: false,
        reason: `git subcommand "${subcmd ?? ""}" is blocked at 90% quota (allowed: ${[...ALLOWED_GIT_SUBCOMMANDS].join(", ")})`,
      };
    }

    if (subcmd === "commit" && !allowNoVerify) {
      const rest = tokens.slice(idx + 1);
      if (rest.includes("--no-verify") || rest.includes("-n")) {
        return {
          ok: false,
          reason: `git commit --no-verify is disabled by allow_git_commit_no_verify = false`,
        };
      }
    }
  }

  return { ok: true };
}

function splitShellChain(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
        cur += ch + cmd[i + 1]!;
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    if ((ch === "&" || ch === "|") && cmd[i + 1] === ch) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tokenizeShellWords(seg: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < seg.length) {
        cur += seg[i + 1]!;
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

export function computeWindowThresholds(
  windows: WindowEvaluation[],
  defaults: DefaultsConfig,
): ThresholdVerdict {
  if (windows.length === 0) {
    return {
      maxUtil: 0,
      triggeredHardAbort: false,
      triggeredFuse: false,
      triggeredWarn: false,
      summary: "unmetered",
    };
  }

  const warnGap = Math.max(0.01, defaults.fuse_watermark - defaults.warn_watermark);
  const abortGap = Math.max(
    0.0,
    defaults.hard_abort_watermark - defaults.fuse_watermark,
  );

  let maxUtil = 0;
  let triggeredHardAbort = false;
  let triggeredFuse = false;
  let triggeredWarn = false;
  let hottestSummary = "";

  for (const w of windows) {
    const fuseAt = w.hard_limit;
    const warnAt = Math.max(0, fuseAt - warnGap);
    const abortAt = Math.min(0.99, fuseAt + abortGap);

    if (w.effective_utilization >= maxUtil) {
      maxUtil = w.effective_utilization;
      hottestSummary = `${w.window_id}=${(w.effective_utilization * 100).toFixed(1)}%/${(fuseAt * 100).toFixed(0)}%`;
    }
    if (w.effective_utilization >= abortAt) triggeredHardAbort = true;
    if (w.effective_utilization >= fuseAt) triggeredFuse = true;
    if (w.effective_utilization >= warnAt) triggeredWarn = true;
  }

  return {
    maxUtil,
    triggeredHardAbort,
    triggeredFuse,
    triggeredWarn,
    summary: hottestSummary,
  };
}

export function computeOverageDollarThresholds(
  attributedUsd: number,
  capUsd: number,
): ThresholdVerdict {
  const warnAt = overageSpendWarnUsd(capUsd);
  const fuseAt = overageSpendFuseUsd(capUsd);
  const ratio = capUsd > 0 ? attributedUsd / capUsd : 0;
  return {
    maxUtil: ratio,
    triggeredWarn: attributedUsd >= warnAt,
    triggeredFuse: attributedUsd >= fuseAt,
    triggeredHardAbort: attributedUsd >= fuseAt,
    summary: `paid overflow $${attributedUsd.toFixed(2)}/$${capUsd.toFixed(2)}`,
  };
}

export function resolveLeaseStateTransition(
  leaseState: LeaseState,
  graceRemaining: number,
  thresholds: ThresholdVerdict,
): LeaseStateTransition {
  if (thresholds.triggeredHardAbort || leaseState === "FUSED") {
    return { nextState: "FUSED", graceRemaining: 0 };
  }
  if (thresholds.triggeredFuse || leaseState === "WRAPPING_UP") {
    return {
      nextState: graceRemaining <= 0 ? "FUSED" : "WRAPPING_UP",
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
  const { input, transition, thresholds, handoffTarget, accountId, allowGitNoVerify } =
    params;
  const graceRemaining = transition.graceRemaining;

  if (transition.nextState === "FUSED") {
    return {
      allow: false,
      leaseState: "FUSED",
      graceRemaining: 0,
      maxUtilization: thresholds.maxUtil,
      reason: `[hungry-agents] Quota fuse exhausted on ${accountId} (${thresholds.summary}). All tools are now blocked to prevent overage. End your turn now; hungry-agents then saves your handoff (${handoffTarget}) and moves this session to another account. Do not ask the user to exit.`,
    };
  }

  if (transition.nextState === "WRAPPING_UP") {
    if (input.category === "self_mcp") {
      return {
        allow: true,
        leaseState: "WRAPPING_UP",
        graceRemaining,
        maxUtilization: thresholds.maxUtil,
      };
    }

    const isHandoffWrite =
      input.category === "write" &&
      isAllowedHandoffTargetPath(input.targetPath, input.cwd, handoffTarget);
    const gitCheck =
      input.category === "shell"
        ? isSafeWrapUpShellCommand(input.shellCommand, allowGitNoVerify)
        : {
            ok: false,
            reason: `tool category "${input.category as NormalizedToolCategory}" is blocked during quota wrap-up`,
          };

    if (!isHandoffWrite && !gitCheck.ok) {
      return {
        allow: false,
        leaseState: "WRAPPING_UP",
        graceRemaining,
        maxUtilization: thresholds.maxUtil,
        reason: `[hungry-agents] Quota at ceiling on ${accountId} (${thresholds.summary}; ${graceRemaining} wrap-up call(s) remaining). Blocked: ${gitCheck.reason}. Allowed wrap-up actions ONLY: git status/diff/add/commit/stash, checkpoint_handoff MCP tool, or writing ${handoffTarget}.`,
      };
    }

    const newGrace = Math.max(0, graceRemaining - 1);
    const stateAfterCall: LeaseState =
      newGrace === 0 ? "FUSED" : "WRAPPING_UP";
    return {
      allow: true,
      leaseState: stateAfterCall,
      graceRemaining: newGrace,
      maxUtilization: thresholds.maxUtil,
      systemNotice: `[hungry-agents] Wrap-up call permitted (${newGrace} remaining on ${accountId}). Finish committing/stashing and call checkpoint_handoff (or write ${handoffTarget}), then stop.`,
    };
  }

  if (transition.nextState === "DRAINING") {
    return {
      allow: true,
      leaseState: "DRAINING",
      graceRemaining,
      maxUtilization: thresholds.maxUtil,
      systemNotice: `[hungry-agents] Warning: ${accountId} reached drain watermark (${thresholds.summary}). Complete your current atomic edit, git add/commit or stash cleanly, call checkpoint_handoff (or write ${handoffTarget}), and end your turn: hungry-agents then moves this session to another account by itself. Do not just stop or ask the user to restart.`,
    };
  }

  return {
    allow: true,
    leaseState: "ACTIVE",
    graceRemaining,
    maxUtilization: thresholds.maxUtil,
  };
}

export function buildPostHookNotice(params: {
  accountId: string;
  handoffTarget: string;
  nextState: LeaseState;
  graceRemaining: number;
  thresholds: ThresholdVerdict;
}): string | undefined {
  const { accountId, handoffTarget, nextState, graceRemaining, thresholds } =
    params;
  if (nextState === "DRAINING") {
    return `[hungry-agents] Account ${accountId} is draining (${thresholds.summary}). Wrap up current step, commit/stash, call checkpoint_handoff (or write ${handoffTarget}), and end your turn before 90%: hungry-agents then moves this session to another account by itself.`;
  }
  if (nextState === "WRAPPING_UP") {
    return `[hungry-agents] Account ${accountId} hit fuse watermark (${thresholds.summary}). Only git status/diff/add/commit/stash and checkpoint_handoff / ${handoffTarget} are permitted (${graceRemaining} calls left). End your turn when done; hungry-agents then moves this session to another account.`;
  }
  if (nextState === "FUSED") {
    return `[hungry-agents] Account ${accountId} is FUSED (${thresholds.summary}). End your turn now; hungry-agents then moves this session to another account.`;
  }
  return undefined;
}