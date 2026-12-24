import {
  NormalizedHookInput,
  NormalizedToolCategory,
} from "../scheduler/fuse-types.js";

const SHELL_TOOLS = new Set([
  "bash",
  "run_command",
  "shell",
  "execute_command",
]);

const WRITE_TOOLS = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "write_file",
  "write_to_file",
  "multi_replace_file_content",
  "edit_file",
  "replace_file_content",
  "str_replace_editor",
]);

const SUBAGENT_TOOLS = new Set([
  "task",
  "invoke_subagent",
  "agent",
  "spawn_agent",
]);

const READ_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "read_file",
  "view_file",
  "find_by_name",
  "grep_search",
]);

function classifyEvent(rawEvent: string): NormalizedHookInput["event"] {
  switch (rawEvent) {
    case "PostToolUse":
    case "PostInvocation":
      return "PostToolUse";
    case "Stop":
      return "Stop";
    case "SessionStart":
      return "SessionStart";
    case "PreInvocation":
      return "PreInvocation";
    default:
      return "PreToolUse";
  }
}

export function classifyTool(
  toolName: string | undefined,
  args: Record<string, unknown>,
): {
  category: NormalizedToolCategory;
  shellCommand?: string;
  targetPath?: string;
} {
  const lower = (toolName ?? "").trim().toLowerCase();

  if (
    lower.includes("hungry-agents") ||
    lower.includes("hungry_agents") ||
    (lower === "call_mcp_tool" &&
      String(args.ServerName ?? "").includes("hungry-agents"))
  ) {
    return { category: "self_mcp" };
  }

  if (SHELL_TOOLS.has(lower)) {
    const cmd =
      (args.command as string | undefined) ??
      (args.CommandLine as string | undefined) ??
      (args.cmd as string | undefined);
    return { category: "shell", shellCommand: cmd };
  }

  if (WRITE_TOOLS.has(lower)) {
    const targetPath =
      (args.file_path as string | undefined) ??
      (args.filePath as string | undefined) ??
      (args.Path as string | undefined) ??
      (args.path as string | undefined) ??
      (args.TargetFile as string | undefined);
    return { category: "write", targetPath };
  }

  if (SUBAGENT_TOOLS.has(lower)) {
    return { category: "subagent" };
  }

  if (READ_TOOLS.has(lower)) {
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
  const transcriptPath =
    (obj.transcript_path as string | undefined) ??
    (obj.transcriptPath as string | undefined);
  const trimmedTranscript =
    typeof transcriptPath === "string" ? transcriptPath.trim() : "";

  return {
    event: classifyEvent(rawEvent),
    leaseId: env.HUNGRY_AGENTS_LEASE_ID ?? null,
    cwd: (obj.cwd as string | undefined) ?? process.cwd(),
    toolName,
    sessionId:
      (obj.session_id as string | undefined) ??
      (obj.sessionId as string | undefined) ??
      (obj.conversationId as string | undefined),
    category: classified.category,
    shellCommand: classified.shellCommand,
    targetPath: classified.targetPath,
    transcriptPath: trimmedTranscript !== "" ? trimmedTranscript : undefined,
    stopContinued: Boolean(obj.continuationActive ?? obj.stopHookActive),
  };
}

export function normalizeOpenCodeHookInput(params: {
  tool?: string;
  args?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  event?: NormalizedHookInput["event"];
  leaseId?: string | null;
  cwd?: string;
}): NormalizedHookInput {
  const tool = String(params.tool ?? "").toLowerCase();
  const classified = classifyTool(tool, params.args ?? {});
  const env = params.env ?? process.env;
  return {
    event: params.event ?? "PreToolUse",
    leaseId:
      params.leaseId ??
      env.HUNGRY_AGENTS_LEASE_ID ??
      null,
    cwd: params.cwd ?? process.cwd(),
    toolName: tool,
    category: classified.category,
    shellCommand: classified.shellCommand,
    targetPath: classified.targetPath,
  };
}

/** What our OpenCode plugin sends on stdin. */
export function parseOpenCodeHookPayload(
  stdin: string,
  explicitEvent?: string,
): NormalizedHookInput {
  const payload = JSON.parse(stdin || "{}") as {
    tool?: string;
    args?: Record<string, unknown>;
    sessionID?: string;
    cwd?: string;
  };
  return {
    ...normalizeOpenCodeHookInput({
      tool: payload.tool,
      args: payload.args,
      event: explicitEvent as NormalizedHookInput["event"],
      cwd: payload.cwd,
    }),
    sessionId: payload.sessionID,
  };
}
