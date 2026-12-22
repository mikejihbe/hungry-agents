import { HookVerdict, NormalizedHookInput } from "../scheduler/fuse-types.js";

export type HookHarness = "claude" | "grok" | "agy";

export interface HookIoResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export const DEFAULT_BLOCK_REASON = "Blocked by hungry-agents quota fuse";

function jsonOutcome(payload: unknown): HookIoResult {
  return { exitCode: 0, stdout: JSON.stringify(payload) + "\n", stderr: "" };
}

function decisionPayload(
  verdict: HookVerdict,
): { decision: "allow" } | { decision: "deny"; reason: string } {
  return verdict.allow
    ? { decision: "allow" }
    : { decision: "deny", reason: verdict.reason ?? DEFAULT_BLOCK_REASON };
}

export function renderNoLeaseOutcome(
  harness: HookHarness,
  explicitEvent?: string,
): HookIoResult {
  if (harness === "agy" || harness === "grok") {
    const payload =
      explicitEvent === "PreToolUse" || !explicitEvent
        ? { decision: "allow" }
        : {};
    return jsonOutcome(payload);
  }
  return { exitCode: 0, stdout: "", stderr: "" };
}

export function renderHookOutcome(
  harness: HookHarness,
  input: NormalizedHookInput,
  verdict: HookVerdict,
): HookIoResult {
  if (harness === "claude") {
    if (input.event === "PreToolUse" && !verdict.allow) {
      return {
        exitCode: 2,
        stdout: "",
        stderr: (verdict.reason ?? DEFAULT_BLOCK_REASON) + "\n",
      };
    }
    if (verdict.systemNotice && input.event === "PreToolUse") {
      return jsonOutcome({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          additionalContext: verdict.systemNotice,
        },
      });
    }
    if (verdict.systemNotice) {
      return jsonOutcome({ additionalContext: verdict.systemNotice });
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  if (harness === "grok" || harness === "agy") {
    if (input.event === "PreToolUse") {
      const base = decisionPayload(verdict);
      return jsonOutcome(
        verdict.systemNotice
          ? { ...base, additionalContext: verdict.systemNotice }
          : base,
      );
    }
    if (input.event === "SessionStart" && verdict.systemNotice) {
      if (harness === "agy") {
        return jsonOutcome({
          injectSteps: [
            { systemMessage: { systemMessage: verdict.systemNotice } },
          ],
        });
      }
      return jsonOutcome({ additionalContext: verdict.systemNotice });
    }
    if (verdict.systemNotice) {
      return jsonOutcome({ additionalContext: verdict.systemNotice });
    }
    if (harness === "agy") {
      return { exitCode: 0, stdout: "{}\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  return { exitCode: 0, stdout: "", stderr: "" };
}

export function renderHookError(
  harness: HookHarness,
  explicitEvent: string | undefined,
  err: unknown,
): HookIoResult {
  const msg = err instanceof Error ? err.message : String(err);
  const errorStderr = `[hungry-agents] hook error: ${msg}\n`;
  // A missing explicit event counts as PreToolUse for every harness.
  const isPreEvent = explicitEvent === "PreToolUse" || !explicitEvent;

  if (harness === "claude") {
    if (!isPreEvent) {
      return { exitCode: 0, stdout: "", stderr: errorStderr };
    }
    return {
      exitCode: 2,
      stdout: "",
      stderr:
        errorStderr +
        "[hungry-agents] Quota fuse unavailable; blocking tool to avoid unbounded spend.\n",
    };
  }

  if (harness === "agy" || harness === "grok") {
    if (isPreEvent) {
      return {
        exitCode: 0,
        stdout:
          JSON.stringify({
            decision: "deny",
            reason: `[hungry-agents] Quota fuse error: ${msg}`,
          }) + "\n",
        stderr: errorStderr,
      };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({ decision: "allow" }) + "\n",
      stderr: errorStderr,
    };
  }

  return { exitCode: 0, stdout: "", stderr: errorStderr };
}

export function applyHookIo(result: HookIoResult): never {
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.stdout) process.stdout.write(result.stdout);
  process.exit(result.exitCode);
}
