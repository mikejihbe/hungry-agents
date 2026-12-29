import type { HookVerdict, NormalizedHookInput } from "../scheduler/rollover-types.js";

export type HookHarness = "claude" | "grok" | "agy" | "opencode" | "codex";

export interface HookIoResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const DEFAULT_BLOCK_REASON = "Blocked by hungry-agents: out of quota";
const SILENT: HookIoResult = { exitCode: 0, stdout: "", stderr: "" };

function reply(payload: unknown): HookIoResult {
  return { ...SILENT, stdout: JSON.stringify(payload) + "\n" };
}

function deny(reason: string | undefined): { decision: "deny"; reason: string } {
  return { decision: "deny", reason: reason ?? DEFAULT_BLOCK_REASON };
}

/** hook.mjs without --event is a pre-tool call for every harness. */
function isPreTool(explicitEvent: string | undefined): boolean {
  return (explicitEvent ?? "PreToolUse") === "PreToolUse";
}

/** What a session we don't manage gets back. */
export function renderNoLeaseOutcome(harness: HookHarness, explicitEvent?: string): HookIoResult {
  if (harness === "grok") return reply(isPreTool(explicitEvent) ? { decision: "allow" } : {});
  // Say nothing to agy before a tool: "allow" would auto-approve it.
  return harness === "agy" && !isPreTool(explicitEvent) ? reply({}) : SILENT;
}

type Renderer = (event: NormalizedHookInput["event"], verdict: HookVerdict) => HookIoResult;

/**
 * Claude and Codex read injected text only from hookSpecificOutput. On Stop it
 * would also force another turn, so nothing is sent there.
 */
function claudeStyle(withNoteOnTool: object): Renderer {
  return (event, { allow, reason, systemNotice, continueWith }) => {
    const preTool = event === "PreToolUse";
    if (preTool && !allow) return { ...SILENT, exitCode: 2, stderr: (reason ?? DEFAULT_BLOCK_REASON) + "\n" };
    if (event === "Stop" && continueWith) return reply({ decision: "block", reason: continueWith });
    if (!systemNotice || event === "Stop" || event === "StopFailure") return SILENT;
    return reply({
      hookSpecificOutput: {
        hookEventName: event,
        ...(preTool ? withNoteOnTool : {}),
        additionalContext: systemNotice,
      },
    });
  };
}

const RENDERERS: Record<HookHarness, Renderer> = {
  claude: claudeStyle({ permissionDecision: "allow" }),
  // Codex fails a hook that says "allow" without rewriting the call.
  codex: claudeStyle({}),

  agy(event, { allow, reason, systemNotice, continueWith }) {
    if (event === "PreToolUse") return allow ? SILENT : reply(deny(reason));
    if (event === "Stop" && continueWith) return reply({ decision: "continue", reason: continueWith });
    const canInject = event === "SessionStart" || event === "PreInvocation";
    return reply(
      canInject && systemNotice ? { injectSteps: [{ systemMessage: { systemMessage: systemNotice } }] } : {},
    );
  },

  // Grok reads a note for the model only here; a top-level field is dropped.
  grok(event, { allow, reason, systemNotice, continueWith }) {
    const note = systemNotice
      ? { hookSpecificOutput: { hookEventName: event, additionalContext: systemNotice } }
      : null;
    if (event === "PreToolUse") return reply({ ...(allow ? { decision: "allow" } : deny(reason)), ...note });
    // Grok takes any note on Stop as a reason to keep going.
    if (event === "Stop") return continueWith ? reply({ decision: "block", reason: continueWith }) : SILENT;
    return note && event !== "StopFailure" ? reply(note) : SILENT;
  },

  opencode(event, { allow, reason, systemNotice, continueWith }) {
    return reply({ allow, reason, notice: event === "StopFailure" ? undefined : systemNotice, continueWith });
  },
};

export function renderHookOutcome(
  harness: HookHarness,
  input: NormalizedHookInput,
  verdict: HookVerdict,
): HookIoResult {
  return RENDERERS[harness]?.(input.event, verdict) ?? SILENT;
}

/** Without a verdict no tool may run, but any other event carries on. */
export function renderHookError(
  harness: HookHarness,
  explicitEvent: string | undefined,
  err: unknown,
): HookIoResult {
  const msg = err instanceof Error ? err.message : String(err);
  const stderr = `[hungry-agents] hook error: ${msg}\n`;
  const reason = `[hungry-agents] Quota check failed: ${msg}`;
  const blocked = isPreTool(explicitEvent);
  switch (harness) {
    case "opencode":
      return { ...reply(blocked ? { allow: false, reason } : { allow: true }), stderr };
    case "agy":
      return { ...reply(blocked ? deny(reason) : {}), stderr };
    case "grok":
      return { ...reply(blocked ? deny(reason) : { decision: "allow" }), stderr };
    default:
      return blocked
        ? {
            ...SILENT,
            exitCode: 2,
            stderr: `${stderr}[hungry-agents] Quota check unavailable; blocking tool to avoid unbounded spend.\n`,
          }
        : { ...SILENT, stderr };
  }
}

export function applyHookIo(result: HookIoResult): never {
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.stdout) process.stdout.write(result.stdout);
  process.exit(result.exitCode);
}
