import { basename, normalize, resolve } from "node:path";
import { accountMaxOverageUsd } from "../overage/account.js";
import {
  isOverageSpendState,
  overageSpendFuseUsd,
  overageSpendWarnUsd,
} from "../overage/classify.js";
import { loadOverageLedger, recordOverageTurnUsd } from "../overage/ledger.js";
import { readLatestUsageFromTranscriptSync } from "../overage/transcript.js";
import { costUsdForUsage } from "../pricing/catalog.js";
import { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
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
  transcriptPath?: string;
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

function computeOverageDollarThresholds(
  attributedUsd: number,
  capUsd: number,
): {
  maxUtil: number;
  triggeredHardAbort: boolean;
  triggeredFuse: boolean;
  triggeredWarn: boolean;
  summary: string;
} {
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

export function evaluateHookEvent(
  config: HungryConfig,
  store: FsStateStore,
  input: NormalizedHookInput,
  paths: HungryPaths,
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

  let lease: LeaseRecord | null = store.getLease(input.leaseId);
  if (!lease || lease.state === "EXITED") {
    return {
      allow: true,
      leaseState: lease?.state ?? "ACTIVE",
      graceRemaining: 0,
      maxUtilization: 0,
    };
  }

  const account: AccountSpec | undefined = config.accounts.find(
    (a) => a.id === lease!.account_id,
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
  const handoffTarget = store.handoffFilePath(lease.lease_id);
  const overageCapUsd = accountMaxOverageUsd(account);

  const windowsBeforeTurn = evaluateAccountWindows(
    account,
    config.defaults,
    store,
    nowMs,
    modelSpec?.windows,
  );
  const overageSpendBeforeTurn = isOverageSpendState(windowsBeforeTurn);

  if (
    (input.event === "PostToolUse" || input.event === "Stop") &&
    modelSpec
  ) {
    if (
      overageSpendBeforeTurn &&
      overageCapUsd !== null &&
      input.transcriptPath
    ) {
      const turn = readLatestUsageFromTranscriptSync(input.transcriptPath);
      if (
        turn &&
        !lease.billed_message_ids.includes(turn.message_id)
      ) {
        const usd = costUsdForUsage(turn.model, turn.usage, paths);
        recordOverageTurnUsd({
          paths,
          accountId: account.id,
          messageId: turn.message_id,
          usd,
          nowMs,
        });
        store.updateLease(lease.lease_id, (l) => {
          l.billed_message_ids.push(turn.message_id);
        });
        lease = store.getLease(lease.lease_id) ?? lease;
      }
    }

    const updated = store.recordOptimisticTurnOnLease({
      lease_id: lease.lease_id,
      window_ids: activeWinIds,
      delta_utilization: modelSpec.optimistic_turn_cost * 0.5,
      est_tokens: input.event === "Stop" ? 8000 : 4000,
      now_ms: nowMs,
    });
    if (updated) lease = updated;
  }

  const windows = evaluateAccountWindows(
    account,
    config.defaults,
    store,
    nowMs,
    modelSpec?.windows,
  );
  let thresholds = computeWindowThresholds(windows, config.defaults);
  if (overageCapUsd !== null && isOverageSpendState(windows)) {
    const ledger = loadOverageLedger(paths, account.id, nowMs);
    thresholds = computeOverageDollarThresholds(
      ledger.attributed_usd,
      overageCapUsd,
    );
  }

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
      store.updateLease(lease.lease_id, (l) => {
        l.state = "FUSED";
        l.grace_remaining = 0;
        l.heartbeat_at_ms = nowMs;
      });
      return {
        allow: false,
        leaseState: "FUSED",
        graceRemaining: 0,
        maxUtilization: thresholds.maxUtil,
        reason: `[hungry-agents] Quota fuse exhausted on ${account.id} (${thresholds.summary}). All tools are now blocked to prevent overage. End your turn immediately; the outer wrapper will save your per-lease handoff (${handoffTarget}).`,
      };
    }

    if (nextState === "WRAPPING_UP") {
      if (input.category === "self_mcp") {
        store.updateLease(lease.lease_id, (l) => {
          l.state = "WRAPPING_UP";
          l.heartbeat_at_ms = nowMs;
        });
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
          ? isSafeWrapUpShellCommand(
              input.shellCommand,
              config.defaults.allow_git_commit_no_verify,
            )
          : {
              ok: false,
              reason: `tool category "${input.category}" is blocked during quota wrap-up`,
            };

      if (!isHandoffWrite && !gitCheck.ok) {
        store.updateLease(lease.lease_id, (l) => {
          l.state = "WRAPPING_UP";
          l.heartbeat_at_ms = nowMs;
        });
        return {
          allow: false,
          leaseState: "WRAPPING_UP",
          graceRemaining,
          maxUtilization: thresholds.maxUtil,
          reason: `[hungry-agents] Quota at ceiling on ${account.id} (${thresholds.summary}; ${graceRemaining} wrap-up call(s) remaining). Blocked: ${gitCheck.reason}. Allowed wrap-up actions ONLY: git status/diff/add/commit/stash, checkpoint_handoff MCP tool, or writing ${handoffTarget}.`,
        };
      }

      const newGrace = Math.max(0, graceRemaining - 1);
      const stateAfterCall: LeaseState =
        newGrace === 0 ? "FUSED" : "WRAPPING_UP";
      store.updateLease(lease.lease_id, (l) => {
        l.state = stateAfterCall;
        l.grace_remaining = newGrace;
        l.heartbeat_at_ms = nowMs;
      });
      return {
        allow: true,
        leaseState: stateAfterCall,
        graceRemaining: newGrace,
        maxUtilization: thresholds.maxUtil,
        systemNotice: `[hungry-agents] Wrap-up call permitted (${newGrace} remaining on ${account.id}). Finish committing/stashing and call checkpoint_handoff (or write ${handoffTarget}), then stop.`,
      };
    }

    if (nextState === "DRAINING") {
      store.updateLease(lease.lease_id, (l) => {
        l.state = "DRAINING";
        l.heartbeat_at_ms = nowMs;
      });
      return {
        allow: true,
        leaseState: "DRAINING",
        graceRemaining,
        maxUtilization: thresholds.maxUtil,
        systemNotice: `[hungry-agents] Warning: ${account.id} reached drain watermark (${thresholds.summary}). Complete your current atomic edit, git add/commit or stash cleanly, call checkpoint_handoff (or write ${handoffTarget}), and end your session.`,
      };
    }

    store.updateLease(lease.lease_id, (l) => {
      l.state = "ACTIVE";
      l.heartbeat_at_ms = nowMs;
    });
    return {
      allow: true,
      leaseState: "ACTIVE",
      graceRemaining,
      maxUtilization: thresholds.maxUtil,
    };
  }

  store.updateLease(lease.lease_id, (l) => {
    l.state = nextState;
    l.grace_remaining = graceRemaining;
    l.heartbeat_at_ms = nowMs;
  });

  let notice: string | undefined;
  if (nextState === "DRAINING") {
    notice = `[hungry-agents] Account ${account.id} is draining (${thresholds.summary}). Wrap up current step, commit/stash, call checkpoint_handoff (or write ${handoffTarget}), and stop before 90%.`;
  } else if (nextState === "WRAPPING_UP") {
    notice = `[hungry-agents] Account ${account.id} hit fuse watermark (${thresholds.summary}). Only git status/diff/add/commit/stash and checkpoint_handoff / ${handoffTarget} are permitted (${graceRemaining} calls left).`;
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
