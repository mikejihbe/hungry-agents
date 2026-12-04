import { HookVerdict, NormalizedHookInput } from "../scheduler/fuse.js";

export type HookHarness = "claude" | "grok" | "agy";

export interface HookIoResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function renderNoLeaseOutcome(
  harness: HookHarness,
  explicitEvent?: string,
): HookIoResult {
  if (harness === "agy" || harness === "grok") {
    const payload =
      explicitEvent === "PreToolUse" || !explicitEvent
        ? { decision: "allow" as const }
        : {};
    return { exitCode: 0, stdout: JSON.stringify(payload) + "\n", stderr: "" };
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
        stderr:
          (verdict.reason ?? "Blocked by hungry-agents quota fuse") + "\n",
      };
    }
    if (verdict.systemNotice) {
      if (input.event === "PreToolUse") {
        return {
          exitCode: 0,
          stdout:
            JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "allow",
                additionalContext: verdict.systemNotice,
              },
            }) + "\n",
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ additionalContext: verdict.systemNotice }) + "\n",
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  if (harness === "grok") {
    if (input.event === "PreToolUse") {
      const payload = verdict.allow
        ? { decision: "allow" as const }
        : {
            decision: "deny" as const,
            reason: verdict.reason ?? "Blocked by hungry-agents quota fuse",
          };
      return { exitCode: 0, stdout: JSON.stringify(payload) + "\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  if (harness === "agy") {
    if (input.event === "PreToolUse") {
      const payload = verdict.allow
        ? { decision: "allow" as const }
        : {
            decision: "deny" as const,
            reason: verdict.reason ?? "Blocked by hungry-agents quota fuse",
          };
      return { exitCode: 0, stdout: JSON.stringify(payload) + "\n", stderr: "" };
    }
    if (input.event === "SessionStart" && verdict.systemNotice) {
      return {
        exitCode: 0,
        stdout:
          JSON.stringify({
            injectSteps: [
              { systemMessage: { systemMessage: verdict.systemNotice } },
            ],
          }) + "\n",
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "{}\n", stderr: "" };
  }

  return { exitCode: 0, stdout: "", stderr: "" };
}

export function renderHookError(
  harness: HookHarness,
  explicitEvent: string | undefined,
  err: unknown,
): HookIoResult {
  const msg = err instanceof Error ? err.message : String(err);
  const isPre =
    explicitEvent === "PreToolUse" ||
    (!explicitEvent && harness === "claude");

  if (harness === "claude" && isPre) {
    return {
      exitCode: 2,
      stdout: "",
      stderr:
        `[hungry-agents] hook error: ${msg}\n` +
        `[hungry-agents] Quota fuse unavailable; blocking tool to avoid unbounded spend.\n`,
    };
  }

  if (harness === "agy" || harness === "grok") {
    if (isPre || explicitEvent === "PreToolUse" || !explicitEvent) {
      return {
        exitCode: 0,
        stdout:
          JSON.stringify({
            decision: "deny",
            reason: `[hungry-agents] Quota fuse error: ${msg}`,
          }) + "\n",
        stderr: `[hungry-agents] hook error: ${msg}\n`,
      };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({ decision: "allow" }) + "\n",
      stderr: `[hungry-agents] hook error: ${msg}\n`,
    };
  }

  return {
    exitCode: 0,
    stdout: "",
    stderr: `[hungry-agents] hook error: ${msg}\n`,
  };
}

export function applyHookIo(result: HookIoResult): void {
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.stdout) process.stdout.write(result.stdout);
  process.exit(result.exitCode);
}