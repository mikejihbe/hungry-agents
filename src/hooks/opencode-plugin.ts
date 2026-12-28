import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * OpenCode 2 plugin. OpenCode runs it under Bun, so it imports none of our code
 * and hands every decision to the same `hook.mjs` the other harnesses run.
 */

interface SessionEvent {
  sessionID: string;
}
interface ToolEvent extends SessionEvent {
  tool: string;
  input: unknown;
}
interface ContextEvent extends SessionEvent {
  system: Array<{ type: "text"; text: string }>;
}
type Hook<E> = (name: string, callback: (event: E) => Promise<void>) => Promise<unknown>;

/** The parts of OpenCode's plugin context used here. */
interface OpenCodeContext {
  tool: { hook: Hook<ToolEvent> };
  session: {
    hook: Hook<ContextEvent>;
    get: (input: { sessionID: string }) => Promise<unknown>;
    synthetic: (input: {
      sessionID: string;
      text: string;
      description?: string;
    }) => Promise<unknown>;
  };
}

interface HookReply {
  allow: boolean;
  reason?: string;
  notice?: string;
  continueWith?: string | undefined;
}

const HOOK_SCRIPT = fileURLToPath(new URL("./hook.mjs", import.meta.url));
const HOOK_TIMEOUT_MS = 10_000;

function runHookScript(
  event: string,
  payload: unknown,
  timeoutMs: number | undefined,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.env["HUNGRY_AGENTS_NODE"] || "node",
      [HOOK_SCRIPT, "--harness", "opencode", "--event", event],
      { timeout: timeoutMs },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    // A hook that exits without reading stdin is reported by `close`.
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

async function runHook(event: string, payload: unknown): Promise<HookReply> {
  try {
    const out = await runHookScript(event, payload, HOOK_TIMEOUT_MS);
    return JSON.parse(out.stdout) as HookReply;
  } catch (err) {
    // Same stance as the other harnesses: no verdict before a tool means no tool.
    return event === "PreToolUse"
      ? { allow: false, reason: `[hungry-agents] Quota check failed: ${err}` }
      : { allow: true };
  }
}

async function setup(ctx: OpenCodeContext): Promise<void> {
  // A shared server's lease belongs to whoever started it, not to its sessions.
  if (!process.env["HUNGRY_AGENTS_LEASE_ID"] || process.argv.includes("--service")) {
    return;
  }
  // `opencode run` exits at idle, so there the turn has to be held open.
  const headless = process.env["HUNGRY_AGENTS_OPENCODE_MODE"] === "run";
  /** What each session has been told. OpenCode keeps none of it between model calls. */
  const told = new Map<string, string[]>();
  const subagents = new Map<string, boolean>();
  // Only the context hook can put text in front of the model.
  const notices: string[] = [];

  /** Subagent sessions share the lease but must not take the parent's mail. */
  async function isSubagent(sessionID: string): Promise<boolean> {
    let known = subagents.get(sessionID);
    if (known === undefined) {
      const found = (await ctx.session.get({ sessionID }).catch(() => null)) as
        | { parentID?: string; data?: { parentID?: string } }
        | null;
      known = Boolean(found?.parentID ?? found?.data?.parentID);
      subagents.set(sessionID, known);
    }
    return known;
  }

  const toolHook = (event: "PreToolUse" | "PostToolUse") => async (e: ToolEvent) => {
    const reply = await runHook(event, {
      tool: e.tool,
      args: e.input,
      cwd: process.cwd(),
    });
    if (reply.notice) notices.push(reply.notice);
    if (!reply.allow) {
      throw new Error(reply.reason ?? "Blocked by hungry-agents: out of quota");
    }
  };
  await ctx.tool.hook("execute.before", toolHook("PreToolUse"));
  await ctx.tool.hook("execute.after", toolHook("PostToolUse"));

  await ctx.session.hook("context", async (e) => {
    if (await isSubagent(e.sessionID)) return;
    const event = told.has(e.sessionID) ? "PreInvocation" : "SessionStart";
    const notes = told.get(e.sessionID) ?? [];
    told.set(e.sessionID, notes);
    const reply = await runHook(event, {
      sessionID: e.sessionID,
      cwd: process.cwd(),
    });
    notes.push(...notices.splice(0));
    if (reply.notice) notes.push(reply.notice);
    e.system.push(...notes.map((text) => ({ type: "text" as const, text })));
  });

  await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
    if (await isSubagent(sessionID)) return;
    const snap = (await ctx.session.get({ sessionID }).catch(() => null)) as
      | {
          error?: unknown;
          data?: { error?: unknown };
          status?: { error?: unknown };
        }
      | null;
    const sessionError =
      snap?.error ?? snap?.data?.error ?? snap?.status?.error;
    // Tells the session process the turn is over, so a spent session can move.
    const stop = await runHook("Stop", {
      sessionID,
      cwd: process.cwd(),
      ...(sessionError ? { error: sessionError } : {}),
    });
    if (stop.continueWith) {
      await ctx.session.synthetic({
        sessionID,
        text: stop.continueWith,
        description: "hungry-agents",
      });
    }
    // Exit 2 carries a child's report on stderr; a second watcher exits at once.
    const wake = runHookScript("MailWatch", {}, undefined)
      .then(async (out) => {
        if (out.code !== 2) return;
        await ctx.session.synthetic({
          sessionID,
          text: out.stderr.trim(),
          description: "hungry-agents child report",
        });
      })
      .catch((err) => console.warn(`[hungry-agents] could not wake: ${err}`));
    if (headless) await wake;
  });
}

export default { id: "hungry-agents", setup };
