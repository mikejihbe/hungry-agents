import type { NormalizedHookInput, NormalizedToolCategory } from "../scheduler/rollover-types.js";

type Fields = Record<string, unknown>;

/** Every name a harness uses for a tool, by what the tool can do. */
const TOOLS: Partial<Record<NormalizedToolCategory, string[]>> = {
  shell: ["bash", "run_command", "shell", "execute_command"],
  write: [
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
    "apply_patch",
  ],
  subagent: ["task", "invoke_subagent", "agent", "spawn_agent"],
  read: ["read", "glob", "grep", "ls", "read_file", "view_file", "find_by_name", "grep_search"],
};

const EVENTS: Record<string, NormalizedHookInput["event"]> = {
  PreToolUse: "PreToolUse",
  PostToolUse: "PostToolUse",
  PostInvocation: "PostToolUse",
  PreInvocation: "PreInvocation",
  Stop: "Stop",
  StopFailure: "StopFailure",
  SessionStart: "SessionStart",
};

/** The first of these fields that holds text; harnesses spell the same field differently. */
function firstText(fields: Fields, ...names: string[]): string | undefined {
  return names.map((name) => fields[name]).find((v): v is string => typeof v === "string" && v.trim() !== "");
}

function readFailure(
  payload: Fields,
): Pick<NormalizedHookInput, "terminationReason" | "failureError" | "failureDetails"> {
  const error = payload["error"] ?? payload["error_type"] ?? payload["errorType"];
  const nested = error && typeof error === "object" ? (error as Fields) : {};
  const details = [
    firstText(nested, "message"),
    firstText(nested, "code"),
    firstText(payload, "api_error_code"),
    firstText(payload, "api_error"),
    firstText(payload, "error_details", "errorDetails", "error_message", "errorMessage"),
  ];
  return {
    terminationReason: firstText(payload, "terminationReason", "termination_reason")?.trim(),
    failureError: (typeof error === "string" ? firstText({ error }, "error") : firstText(nested, "type", "code", "name"))?.trim(),
    failureDetails:
      details
        .filter((d) => d !== undefined)
        .map((d) => d.trim())
        .join(" — ") || undefined,
  };
}

/** Codex edits by patch; only a patch of one file has a single target. */
function patchedFile(args: Fields): string | undefined {
  const files = [...(firstText(args, "command")?.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm) ?? [])];
  return files.length === 1 ? files[0]![1]!.trim() : undefined;
}

function classifyTool(
  toolName: string | undefined,
  args: Fields,
): Pick<NormalizedHookInput, "category" | "shellCommand" | "targetPath"> {
  const name = (toolName ?? "").trim().toLowerCase();
  const server = name === "call_mcp_tool" ? String(args["ServerName"] ?? "") : name;
  if (/hungry[-_]agents/.test(server)) return { category: "self_mcp" };
  const category =
    (Object.keys(TOOLS) as NormalizedToolCategory[]).find((c) => TOOLS[c]!.includes(name)) ?? "other";
  return {
    category,
    shellCommand: category === "shell" ? firstText(args, "command", "CommandLine", "cmd") : undefined,
    targetPath:
      category === "write"
        ? (firstText(args, "file_path", "filePath", "Path", "path", "TargetFile") ?? patchedFile(args))
        : undefined,
  };
}

function parseFields(json: string): Fields {
  try {
    return JSON.parse(json) as Fields;
  } catch {
    return {};
  }
}

/** What Claude Code, Grok and Antigravity send on stdin. */
export function parseStdinHookPayload(
  rawJson: string,
  explicitEvent: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): NormalizedHookInput {
  const payload = parseFields(rawJson);
  const agyCall = payload["toolCall"] as { name?: string; args?: Fields } | undefined;
  const toolName = firstText(payload, "tool_name", "toolName") ?? agyCall?.name;
  const toolArgs = (payload["tool_input"] ?? payload["toolInput"] ?? agyCall?.args ?? {}) as Fields;
  const event = explicitEvent ?? firstText(payload, "hookEventName", "hook_event_name") ?? "";
  return {
    event: EVENTS[event] ?? "PreToolUse",
    leaseId: env["HUNGRY_AGENTS_LEASE_ID"] ?? null,
    cwd: firstText(payload, "cwd") ?? process.cwd(),
    toolName,
    sessionId: firstText(payload, "session_id", "sessionId", "conversationId"),
    ...classifyTool(toolName, toolArgs),
    // Claude's name for it, then Grok's. `agent_type` alone may be a main session run as an agent.
    inSubagent: Boolean(payload["agent_id"] ?? payload["subagentType"]),
    transcriptPath: firstText(payload, "transcript_path", "transcriptPath")?.trim(),
    stopContinued: Boolean(payload["continuationActive"] ?? payload["stopHookActive"] ?? payload["stop_hook_active"]),
    ...readFailure(payload),
  };
}

/** What our OpenCode plugin sends on stdin. */
export function parseOpenCodeHookPayload(stdin: string, explicitEvent?: string): NormalizedHookInput {
  const payload = JSON.parse(stdin || "{}") as Fields;
  const toolName = firstText(payload, "tool")?.toLowerCase() ?? "";
  return {
    event: EVENTS[explicitEvent ?? ""] ?? "PreToolUse",
    leaseId: process.env["HUNGRY_AGENTS_LEASE_ID"] ?? null,
    cwd: firstText(payload, "cwd") ?? process.cwd(),
    toolName,
    sessionId: firstText(payload, "sessionID"),
    ...classifyTool(toolName, (payload["args"] ?? {}) as Fields),
    ...readFailure(payload),
  };
}
