import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../config/schema.js";
import { StateStore } from "../db/store.js";
import { resolveHungryPaths } from "../paths.js";
import {
  evaluateHookEvent,
  NormalizedHookInput,
  NormalizedToolCategory,
} from "../scheduler/fuse.js";

function classifyTool(
  toolName: string | undefined,
  args: Record<string, unknown>,
): {
  category: NormalizedToolCategory;
  shellCommand?: string;
  targetPath?: string;
} {
  const name = (toolName ?? "").trim();
  const lower = name.toLowerCase();

  // Self MCP tools from hungry-agents
  if (
    lower.includes("hungry-agents") ||
    lower.includes("hungry_agents") ||
    (lower === "call_mcp_tool" &&
      String(args.ServerName ?? "").includes("hungry-agents"))
  ) {
    return { category: "self_mcp" };
  }

  // Shell execution across Claude (Bash), Grok (Bash/bash), Antigravity (run_command), OpenCode (bash)
  if (
    lower === "bash" ||
    lower === "run_command" ||
    lower === "shell" ||
    lower === "execute_command"
  ) {
    const cmd =
      (args.command as string | undefined) ??
      (args.CommandLine as string | undefined) ??
      (args.cmd as string | undefined);
    return { category: "shell", shellCommand: cmd };
  }

  // File write/edit tools
  if (
    lower === "write" ||
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "notebookedit" ||
    lower === "write_file" ||
    lower === "edit_file" ||
    lower === "replace_file_content" ||
    lower === "str_replace_editor"
  ) {
    const targetPath =
      (args.file_path as string | undefined) ??
      (args.filePath as string | undefined) ??
      (args.Path as string | undefined) ??
      (args.path as string | undefined) ??
      (args.TargetFile as string | undefined);
    return { category: "write", targetPath };
  }

  // Subagent spawning
  if (
    lower === "task" ||
    lower === "invoke_subagent" ||
    lower === "agent" ||
    lower === "spawn_agent"
  ) {
    return { category: "subagent" };
  }

  // Read-only navigation
  if (
    lower === "read" ||
    lower === "glob" ||
    lower === "grep" ||
    lower === "ls" ||
    lower === "read_file" ||
    lower === "view_file" ||
    lower === "find_by_name" ||
    lower === "grep_search"
  ) {
    return { category: "read" };
  }

  return { category: "other" };
}

export function parseStdinHookPayload(
  rawJson: string,
  explicitEvent: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): NormalizedHookInput {
  let obj: Record<string, unknown> = {};
  if (rawJson.trim() !== "") {
    try {
      obj = JSON.parse(rawJson) as Record<string, unknown>;
    } catch {
      obj = {};
    }
  }

  const rawEvent =
    explicitEvent ??
    (obj.hookEventName as string | undefined) ??
    (obj.hook_event_name as string | undefined) ??
    "PreToolUse";

  let event: NormalizedHookInput["event"] = "PreToolUse";
  if (rawEvent === "PostToolUse" || rawEvent === "PostInvocation") {
    event = "PostToolUse";
  } else if (rawEvent === "Stop") {
    event = "Stop";
  } else if (rawEvent === "SessionStart" || rawEvent === "PreInvocation") {
    event = "SessionStart";
  }

  // Extract tool name & args across Claude, Grok, and Antigravity schemas
  const agyToolCall = obj.toolCall as
    | { name?: string; args?: Record<string, unknown> }
    | undefined;
  const toolName =
    (obj.tool_name as string | undefined) ??
    (obj.toolName as string | undefined) ??
    agyToolCall?.name;

  const toolArgs =
    ((obj.tool_input ?? obj.toolInput ?? agyToolCall?.args) as
      | Record<string, unknown>
      | undefined) ?? {};

  const classified = classifyTool(toolName, toolArgs);
  const cwd = (obj.cwd as string | undefined) ?? process.cwd();
  const leaseId = env.HUNGRY_AGENTS_LEASE_ID ?? null;

  return {
    event,
    leaseId,
    cwd,
    toolName,
    category: classified.category,
    shellCommand: classified.shellCommand,
    targetPath: classified.targetPath,
  };
}

function main(): void {
  const { values } = parseArgs({
    options: {
      harness: { type: "string", default: "claude" },
      event: { type: "string" },
    },
    strict: false,
  });

  const harness = String(values.harness ?? "claude");
  const explicitEvent =
    typeof values.event === "string" ? values.event : undefined;

  // Fast exit if running outside a hungry-agents managed lease
  const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID;
  if (!leaseId) {
    if (harness === "agy" || harness === "grok") {
      process.stdout.write(
        JSON.stringify(
          explicitEvent === "PreToolUse" || !explicitEvent
            ? { decision: "allow" }
            : {},
        ) + "\n",
      );
    }
    process.exit(0);
  }

  let stdinText = "";
  try {
    stdinText = readFileSync(0, "utf8");
  } catch {
    stdinText = "";
  }

  const paths = resolveHungryPaths();
  let store: StateStore | null = null;
  try {
    const config = loadConfig(paths);
    store = new StateStore(paths.dbFile);
    const input = parseStdinHookPayload(stdinText, explicitEvent);
    const verdict = evaluateHookEvent(config, store, input);

    if (harness === "claude") {
      if (input.event === "PreToolUse" && !verdict.allow) {
        process.stderr.write(
          (verdict.reason ?? "Blocked by hungry-agents quota fuse") + "\n",
        );
        process.exit(2);
      }
      if (verdict.systemNotice) {
        if (input.event === "PreToolUse") {
          process.stdout.write(
            JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "allow",
                additionalContext: verdict.systemNotice,
              },
            }) + "\n",
          );
        } else {
          process.stdout.write(
            JSON.stringify({
              additionalContext: verdict.systemNotice,
            }) + "\n",
          );
        }
      }
      process.exit(0);
    }

    if (harness === "grok") {
      if (input.event === "PreToolUse") {
        if (!verdict.allow) {
          process.stdout.write(
            JSON.stringify({
              decision: "deny",
              reason: verdict.reason ?? "Blocked by hungry-agents quota fuse",
            }) + "\n",
          );
        } else {
          process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
        }
      }
      process.exit(0);
    }

    if (harness === "agy") {
      if (input.event === "PreToolUse") {
        if (!verdict.allow) {
          process.stdout.write(
            JSON.stringify({
              decision: "deny",
              reason: verdict.reason ?? "Blocked by hungry-agents quota fuse",
            }) + "\n",
          );
        } else {
          process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
        }
      } else if (input.event === "SessionStart" && verdict.systemNotice) {
        process.stdout.write(
          JSON.stringify({
            injectSteps: [
              { systemMessage: { systemMessage: verdict.systemNotice } },
            ],
          }) + "\n",
        );
      } else {
        process.stdout.write("{}\n");
      }
      process.exit(0);
    }
  } catch {
    // Fail gracefully if config/db unreadable inside hook
    if (harness === "agy" || harness === "grok") {
      process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    }
    process.exit(0);
  } finally {
    store?.close();
  }
}

// Only execute CLI main when invoked directly as hook.mjs
if (
  process.argv[1] &&
  (process.argv[1].endsWith("hook.mjs") ||
    process.argv[1].endsWith("hook-entry.ts"))
) {
  main();
}
