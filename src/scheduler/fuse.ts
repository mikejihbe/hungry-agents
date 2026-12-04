import { basename, normalize } from "node:path";
import { StateStore } from "../db/store.js";
import {
  AccountSpec,
  DefaultsConfig,
  HungryConfig,
  LeaseRecord,
  LeaseState,
  WindowEvaluation,
} from "../types.js";
import { evaluateAccountWindows } from "./engine.js";

export type NormalizedToolCategory =
  | "shell"
  | "write"
  | "read"
  | "subagent"
  | "self_mcp"
  | "other";

export interface NormalizedHookInput {
  event: "PreToolUse" | "PostToolUse" | "Stop" | "SessionStart";
  leaseId: string | null;
  cwd: string;
  toolName?: string;
  category?: NormalizedToolCategory;
  shellCommand?: string;
  targetPath?: string;
}

export interface HookVerdict {
  allow: boolean;
  leaseState: LeaseState;
  graceRemaining: number;
  maxUtilization: number;
  reason?: string;
  systemNotice?: string;
}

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

export function isHandoffFilePath(targetPath: string | undefined): boolean {
  if (!targetPath) return false;
  const norm = normalize(targetPath).replace(/\\/g, "/");
  return (
    norm.endsWith("/.hungry-agents/handoff.md") ||
    norm === ".hungry-agents/handoff.md" ||
    basename(norm).toLowerCase() === "handoff.md"
  );
}

/**
 * Strictly validates that a shell command during WRAPPING_UP only invokes safe
 * local git inspection/staging/commit/stash operations (and no test runners,
 * pushes, subshells, pipes, or arbitrary binaries).
 */
export function isSafeWrapUpShellCommand(
  command: string | undefined,
  allowNoVerify: boolean,
): { ok: boolean; reason?: string } {
  if (!command || command.trim() === "") {
    return { ok: false, reason: "empty shell command" };
  }

  // Disallow command substitution, backgrounding, pipes, or file redirections in wrap-up mode
  if (/[`$|<>]|(?<!&)&(?!&)/.test(command)) {
    return {
      ok: false,
      reason:
        "pipes, redirects, backgrounding, and command substitution are disallowed during quota wrap-up",
    };
  }

  // Split chained statements on &&, ||, or ; outside quotes
  const segments = splitShellChain(command);
  if (segments.length === 0) {
    return { ok: false, reason: "could not parse shell command" };
  }

  for (const rawSeg of segments) {
    const tokens = tokenizeShellWords(rawSeg);
    if (tokens.length === 0) continue;

    // Allow optional leading `cd <dir>` before git commands
    if (tokens[0] === "cd" && tokens.length <= 2) {
      continue;
    }

    if (tokens[0] !== "git") {
      return {
        ok: false,
        reason: `command "${tokens[0]}" is blocked at 90% quota; only git status/diff/add/commit/stash and handoff.md writes are allowed`,
      };
    }

    // Skip global git flags like `-C <dir>` or `--no-pager`
    let idx = 1;
    while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
      const flag = tokens[idx]!;
      if (flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree") {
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
      if (ch === quote) {
        quote = null;
      }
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
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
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

function computeWindowThresholds(
  windows: WindowEvaluation[],
  defaults: DefaultsConfig,
): {
  maxUtil: number;
  triggeredHardAbort: boolean;
  triggeredFuse: boolean;
  triggeredWarn: boolean;
  summary: string;
} {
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
    if (w.effective_utilization >= abortAt) {
      triggeredHardAbort = true;
    }
    if (w.effective_utilization >= fuseAt) {
      triggeredFuse = true;
    }
    if (w.effective_utilization >= warnAt) {
      triggeredWarn = true;
    }
  }

  return {
    maxUtil,
    triggeredHardAbort,
    triggeredFuse,
    triggeredWarn,
    summary: hottestSummary,
  };
}

export function evaluateHookEvent(
  config: HungryConfig,
  store: StateStore,
  input: NormalizedHookInput,
  nowMs: number = Date.now(),
): HookVerdict {
  if (!input.leaseId) {
    return {
      allow: true,
      leaseState: "ACTIVE",
      graceRemaining: config.defaults.wrap_up_grace_calls,
      maxUtilization: 0,
    };
  }

  const lease: LeaseRecord | null = store.getLease(input.leaseId);
  if (!lease || lease.state === "EXITED") {
    return {
      allow: true,
      leaseState: lease?.state ?? "ACTIVE",
      graceRemaining: 0,
      maxUtilization: 0,
    };
  }

  const account: AccountSpec | undefined = config.accounts.find(
    (a) => a.id === lease.account_id,
  );
  if (!account) {
    return {
      allow: true,
      leaseState: lease.state,
      graceRemaining: lease.grace_remaining,
      maxUtilization: 0,
    };
  }

  const modelSpec = account.models[lease.tier];
  const activeWinIds =
    modelSpec?.windows ?? account.windows.map((w) => w.id);

  // On PostToolUse or Stop, increment optimistic turn delta before re-evaluating thresholds
  if (input.event === "PostToolUse" && modelSpec && modelSpec.optimistic_turn_cost > 0) {
    // Charge fractional per-tool-step optimistic burn (half a full turn per tool invocation)
    store.recordOptimisticTurn({
      lease_id: lease.lease_id,
      account_id: account.id,
      window_ids: activeWinIds,
      tier: lease.tier,
      model_id: lease.model_id,
      delta_utilization: modelSpec.optimistic_turn_cost * 0.5,
      now_ms: nowMs,
    });
  } else if (input.event === "Stop" && modelSpec && modelSpec.optimistic_turn_cost > 0) {
    store.recordOptimisticTurn({
      lease_id: lease.lease_id,
      account_id: account.id,
      window_ids: activeWinIds,
      tier: lease.tier,
      model_id: lease.model_id,
      delta_utilization: modelSpec.optimistic_turn_cost * 0.5,
      now_ms: nowMs,
    });
  }

  const windows = evaluateAccountWindows(
    account,
    config.defaults,
    store,
    nowMs,
    modelSpec?.windows,
  );
  const thresholds = computeWindowThresholds(windows, config.defaults);

  let nextState: LeaseState = lease.state;
  let graceRemaining = lease.grace_remaining;

  if (thresholds.triggeredHardAbort || lease.state === "FUSED") {
    nextState = "FUSED";
    graceRemaining = 0;
  } else if (thresholds.triggeredFuse || lease.state === "WRAPPING_UP") {
    nextState = graceRemaining <= 0 ? "FUSED" : "WRAPPING_UP";
  } else if (thresholds.triggeredWarn || lease.state === "DRAINING") {
    nextState = "DRAINING";
  }

  if (input.event === "PreToolUse") {
    if (nextState === "FUSED") {
      store.updateLeaseState(lease.lease_id, "FUSED", {
        grace_remaining: 0,
        now_ms: nowMs,
      });
      return {
        allow: false,
        leaseState: "FUSED",
        graceRemaining: 0,
        maxUtilization: thresholds.maxUtil,
        reason: `[hungry-agents] Quota fuse exhausted on ${account.id} (${thresholds.summary}). All tools are now blocked to prevent overage. End your turn immediately; the outer wrapper will preserve your handoff state.`,
      };
    }

    if (nextState === "WRAPPING_UP") {
      // Allow self MCP tools without consuming wrap-up grace
      if (input.category === "self_mcp") {
        store.updateLeaseState(lease.lease_id, "WRAPPING_UP", {
          grace_remaining: graceRemaining,
          now_ms: nowMs,
        });
        return {
          allow: true,
          leaseState: "WRAPPING_UP",
          graceRemaining,
          maxUtilization: thresholds.maxUtil,
        };
      }

      const isHandoffWrite =
        input.category === "write" && isHandoffFilePath(input.targetPath);
      const gitCheck =
        input.category === "shell"
          ? isSafeWrapUpShellCommand(
              input.shellCommand,
              config.defaults.allow_git_commit_no_verify,
            )
          : { ok: false, reason: `tool category "${input.category}" is blocked during quota wrap-up` };

      if (!isHandoffWrite && !gitCheck.ok) {
        store.updateLeaseState(lease.lease_id, "WRAPPING_UP", {
          grace_remaining: graceRemaining,
          now_ms: nowMs,
        });
        return {
          allow: false,
          leaseState: "WRAPPING_UP",
          graceRemaining,
          maxUtilization: thresholds.maxUtil,
          reason: `[hungry-agents] Quota at ceiling on ${account.id} (${thresholds.summary}; ${graceRemaining} wrap-up call(s) remaining). Blocked: ${gitCheck.reason}. Allowed wrap-up actions ONLY: git status/diff/add/commit/stash and writing .hungry-agents/handoff.md, then stop.`,
        };
      }

      const newGrace = Math.max(0, graceRemaining - 1);
      const stateAfterCall: LeaseState =
        newGrace === 0 ? "FUSED" : "WRAPPING_UP";
      store.updateLeaseState(lease.lease_id, stateAfterCall, {
        grace_remaining: newGrace,
        now_ms: nowMs,
      });
      return {
        allow: true,
        leaseState: stateAfterCall,
        graceRemaining: newGrace,
        maxUtilization: thresholds.maxUtil,
        systemNotice: `[hungry-agents] Wrap-up call permitted (${newGrace} remaining on ${account.id}). Finish committing/stashing and writing .hungry-agents/handoff.md, then stop.`,
      };
    }

    if (nextState === "DRAINING") {
      store.updateLeaseState(lease.lease_id, "DRAINING", { now_ms: nowMs });
      return {
        allow: true,
        leaseState: "DRAINING",
        graceRemaining,
        maxUtilization: thresholds.maxUtil,
        systemNotice: `[hungry-agents] Warning: ${account.id} reached drain watermark (${thresholds.summary}). Complete your current atomic edit, run at most one narrow verification command, git add/commit or stash cleanly, write .hungry-agents/handoff.md, and end your session.`,
      };
    }

    store.updateLeaseState(lease.lease_id, "ACTIVE", { now_ms: nowMs });
    return {
      allow: true,
      leaseState: "ACTIVE",
      graceRemaining,
      maxUtilization: thresholds.maxUtil,
    };
  }

  // PostToolUse / Stop / SessionStart state sync
  store.updateLeaseState(lease.lease_id, nextState, {
    grace_remaining: graceRemaining,
    now_ms: nowMs,
  });

  let notice: string | undefined;
  if (nextState === "DRAINING") {
    notice = `[hungry-agents] Account ${account.id} is draining (${thresholds.summary}). Wrap up current step, commit/stash, write .hungry-agents/handoff.md, and stop before 90%.`;
  } else if (nextState === "WRAPPING_UP") {
    notice = `[hungry-agents] Account ${account.id} hit fuse watermark (${thresholds.summary}). Only git status/diff/add/commit/stash and writing .hungry-agents/handoff.md are permitted (${graceRemaining} calls left).`;
  } else if (nextState === "FUSED") {
    notice = `[hungry-agents] Account ${account.id} is FUSED (${thresholds.summary}). Stop immediately so hungry-agents can roll work over to the next account.`;
  }

  return {
    allow: nextState !== "FUSED",
    leaseState: nextState,
    graceRemaining,
    maxUtilization: thresholds.maxUtil,
    systemNotice: notice,
  };
}
