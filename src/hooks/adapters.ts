import { HookVerdict, NormalizedHookInput } from "../scheduler/fuse-types.js";

export type HookHarness = "claude" | "grok" | "agy" | "opencode";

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
  if (harness === "agy") {
    // Say nothing before a tool: "allow" would auto-approve it in sessions we don't manage.
    return explicitEvent === "PreToolUse" || !explicitEvent
      ? { exitCode: 0, stdout: "", stderr: "" }
      : jsonOutcome({});
  }
  if (harness === "grok") {
    const payload =
      explicitEvent === "PreToolUse" || !explicitEvent
        ? { decision: "allow" }
        : {};
    return jsonOutcome(payload);
  }
  return { exitCode: 0, stdout: "", stderr: "" };
}

/** Grok reads a note for the model only here; a top-level field is dropped. */
function grokNote(event: string, notice: string | undefined): object {
  return notice
    ? { hookSpecificOutput: { hookEventName: event, additionalContext: notice } }
    : {};
}

export function renderHookOutcome(
  harness: HookHarness,
  input: NormalizedHookInput,
  verdict: HookVerdict,
): HookIoResult {
  if (input.event === "StopFailure") {
    if (harness === "opencode") {
      return jsonOutcome({ allow: verdict.allow, reason: verdict.reason });
    }
    if (harness === "agy") {
      return jsonOutcome({});
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  if (harness === "opencode") {
    return jsonOutcome({
      allow: verdict.allow,
      reason: verdict.reason,
      notice: verdict.systemNotice,
      continueWith: verdict.continueWith,
    });
  }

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
    if (input.event === "Stop" && verdict.continueWith) {
      return jsonOutcome({ decision: "block", reason: verdict.continueWith });
    }
    // Claude reads injected text only from hookSpecificOutput. On Stop it would
    // also force another turn, so nothing is sent there.
    if (verdict.systemNotice && input.event !== "Stop") {
      return jsonOutcome({
        hookSpecificOutput: {
          hookEventName: input.event,
          additionalContext: verdict.systemNotice,
        },
      });
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  if (harness === "agy") {
    if (input.event === "Stop" && verdict.continueWith) {
      return jsonOutcome({ decision: "continue", reason: verdict.continueWith });
    }
    if (input.event === "PreToolUse") {
      return verdict.allow
        ? { exitCode: 0, stdout: "", stderr: "" }
        : jsonOutcome(decisionPayload(verdict));
    }
    const canInject =
      input.event === "SessionStart" || input.event === "PreInvocation";
    return jsonOutcome(
      canInject && verdict.systemNotice
        ? {
            injectSteps: [
              { systemMessage: { systemMessage: verdict.systemNotice } },
            ],
          }
        : {},
    );
  }

  if (harness === "grok") {
    if (input.event === "Stop" && verdict.continueWith) {
      return jsonOutcome({ decision: "block", reason: verdict.continueWith });
    }
    if (input.event === "PreToolUse") {
      return jsonOutcome({
        ...decisionPayload(verdict),
        ...grokNote(input.event, verdict.systemNotice),
      });
    }
    if (verdict.systemNotice) {
      return jsonOutcome(grokNote(input.event, verdict.systemNotice));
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

  if (harness === "opencode") {
    return {
      ...jsonOutcome({
        allow: !isPreEvent,
        reason: isPreEvent ? `[hungry-agents] Quota fuse error: ${msg}` : undefined,
      }),
      stderr: errorStderr,
    };
  }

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
      stdout:
        JSON.stringify(harness === "agy" ? {} : { decision: "allow" }) + "\n",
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
