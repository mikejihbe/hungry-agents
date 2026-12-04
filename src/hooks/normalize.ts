import { NormalizedHookInput, NormalizedToolCategory } from "../scheduler/fuse.js";

export function classifyTool(
  toolName: string | undefined,
  args: Record<string, unknown>,
): {
  category: NormalizedToolCategory;
  shellCommand?: string;
  targetPath?: string;
} {
  const name = (toolName ?? "").trim();
  const lower = name.toLowerCase();

  if (
    lower.includes("hungry-agents") ||
    lower.includes("hungry_agents") ||
    (lower === "call_mcp_tool" &&
      String(args.ServerName ?? "").includes("hungry-agents"))
  ) {
    return { category: "self_mcp" };
  }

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

  if (
    lower === "task" ||
    lower === "invoke_subagent" ||
    lower === "agent" ||
    lower === "spawn_agent"
  ) {
    return { category: "subagent" };
  }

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

  const transcriptPath =
    (obj.transcript_path as string | undefined) ??
    (obj.transcriptPath as string | undefined);

  return {
    event,
    leaseId,
    cwd,
    toolName,
    category: classified.category,
    shellCommand: classified.shellCommand,
    targetPath: classified.targetPath,
    transcriptPath:
      typeof transcriptPath === "string" && transcriptPath.trim() !== ""
        ? transcriptPath.trim()
        : undefined,
  };
}

export function normalizeOpenCodeHookInput(params: {
  tool?: string;
  args?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}): NormalizedHookInput {
  const tool = String(params.tool ?? "").toLowerCase();
  const args = params.args ?? {};
  const classified = classifyTool(tool, args);
  return {
    event: "PreToolUse",
    leaseId: (params.env ?? process.env).HUNGRY_AGENTS_LEASE_ID ?? null,
    cwd: process.cwd(),
    toolName: tool,
    category: classified.category,
    shellCommand: classified.shellCommand,
    targetPath: classified.targetPath,
  };
}