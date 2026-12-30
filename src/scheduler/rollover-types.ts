import type { LeaseState } from "../types.js";

export type NormalizedToolCategory =
  | "shell"
  | "write"
  | "read"
  | "subagent"
  | "self_mcp"
  | "other";

export interface NormalizedHookInput {
  event:
    | "PreToolUse"
    | "PostToolUse"
    | "PreInvocation"
    | "Stop"
    | "StopFailure"
    | "SessionStart";
  leaseId: string | null;
  cwd: string;
  sessionId?: string | undefined;
  toolName?: string | undefined;
  category?: NormalizedToolCategory;
  shellCommand?: string | undefined;
  targetPath?: string | undefined;
  transcriptPath?: string | undefined;
  /** A subagent made this call, and reads the answer. */
  inSubagent?: boolean;
  /** The turn is already running because a Stop hook continued it. */
  stopContinued?: boolean;
  /** Executor stop reason when provided by the harness (e.g. agy "ERROR"). */
  terminationReason?: string | undefined;
  /** Error code or message reported on StopFailure / Stop (e.g. "rate_limit"). */
  failureError?: string | undefined;
  /** Detailed provider error text reported on StopFailure / Stop. */
  failureDetails?: string | undefined;
}

export interface HookVerdict {
  allow: boolean;
  leaseState: LeaseState;
  graceRemaining: number;
  maxUtilization: number;
  reason?: string;
  systemNotice?: string | undefined;
  /** Stop event only: keep the turn going with this text. */
  continueWith?: string | undefined;
}

export interface ThresholdVerdict {
  maxUtil: number;
  triggeredHardAbort: boolean;
  triggeredRollover: boolean;
  triggeredWarn: boolean;
  summary: string;
}

export interface LeaseStateTransition {
  nextState: LeaseState;
  graceRemaining: number;
}