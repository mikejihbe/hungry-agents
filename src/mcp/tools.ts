import { loadConfig } from "../config/schema.js";
import { markFinished, NOT_MANAGED, writeExplicitHandoff } from "../handoff/fallback.js";
import { runAgentsPost, runAgentsSend, runAgentsStatus } from "../orchestration/agents-cli.js";
import { closeChild } from "../orchestration/close.js";
import { runSpawn } from "../orchestration/spawn.js";
import { type MessageKind, RESULT_OUTCOMES, type ResultOutcome } from "../orchestration/types.js";
import { type HungryPaths, resolveHungryPaths } from "../paths.js";
import { buildLeaseBudgetView } from "../session/lease-budget-view.js";
import { routeWorkForTier } from "../session/routed-launcher.js";
import { FsStateStore } from "../state/fs-store.js";
import { CAPABILITY_TIERS, type CapabilityTier, HARNESS_IDS, type HarnessId, type HungryConfig } from "../types.js";
import { parseMcpAdd } from "./add-args.js";
import { addSharedServer, defaultTags } from "./registry.js";

interface ToolCall {
  args: Record<string, unknown>;
  config: HungryConfig;
  store: FsStateStore;
  paths: HungryPaths;
}

interface Tool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, object>;
    required?: string[];
    additionalProperties: false;
  };
  run(call: ToolCall): unknown;
}

function tool(
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[],
  run: Tool["run"],
): Tool {
  const inputSchema = { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
  return { name, description, inputSchema: inputSchema as Tool["inputSchema"], run };
}

const text = { type: "string" };
const yesNo = { type: "boolean" };
const oneOf = (values: readonly string[], description?: string) => ({
  type: "string",
  enum: [...values],
  ...(description ? { description } : {}),
});

/** A required text argument; models do send blank ones. */
function requireText(args: ToolCall["args"], name: string): string {
  const value = String(args[name] ?? "").trim();
  if (!value) throw new Error(`${name} must be non-empty`);
  return value;
}

const tierOf = ({ args, config }: ToolCall) =>
  (args["tier"] as CapabilityTier | undefined) ?? config.defaults.default_tier;

function checkpointHandoff({ args, config, store }: ToolCall) {
  const move = args["move"] === true;
  const leaseId = process.env["HUNGRY_AGENTS_LEASE_ID"];
  if (args["done"] === true) {
    const lease = store.getLease(leaseId ?? "");
    if (!lease) throw new Error(NOT_MANAGED);
    const summary = String(args["summary_markdown"] ?? "").trim();
    return { ok: true, lease_id: lease.lease_id, next: markFinished(store, lease, { summary, move }) };
  }
  const summaryMarkdown = requireText(args, "summary_markdown");
  const lease = leaseId
    ? store.getLease(leaseId)
    : // Only holds the handoff. The session is not ours, so nothing runs this lease.
      store.createLease({
        account_id: process.env["HUNGRY_AGENTS_ACCOUNT_ID"] ?? "unmanaged",
        cli: "claude",
        tier: config.defaults.default_tier,
        pid: process.pid,
        worktree_path: process.cwd(),
        grace_remaining: 0,
        state: "EXITED",
        ended_at_ms: Date.now(),
      });
  if (!lease) throw new Error(`Lease "${leaseId}" not found`);
  const { handoffPath, next } = writeExplicitHandoff({ store, lease, summaryMarkdown, move });
  return { ok: true, lease_id: lease.lease_id, handoff_path: handoffPath, next };
}

const TOOLS: Tool[] = [
  tool(
    "add_mcp_server",
    "Add an MCP server for every agent and account. Use this whenever asked to add, install or connect an MCP server, instead of `claude mcp add` or editing a config. Give the server's official URL, or the command that runs it. A browser opens if it needs a sign-in; never ask the user for tokens.",
    {
      name: { type: "string", description: "Short name, e.g. linear" },
      url: { type: "string", description: "Remote server URL" },
      command: { type: "string", description: "For a local server: the program to run" },
      args: { type: "array", items: text },
    },
    ["name"],
    ({ args, paths }) => {
      const argv = [String(args["name"] ?? "")];
      if (args["url"]) argv.push("--url", String(args["url"]));
      else if (args["command"]) argv.push("--", String(args["command"]), ...((args["args"] as string[]) ?? []));
      const { name, server } = parseMcpAdd(argv);
      return addSharedServer(paths, { name, server, tags: defaultTags(paths) });
    },
  ),
  tool(
    "budget_status",
    "Return this agent session's live quota utilization, pace-corridor ceiling, lease state (ACTIVE/DRAINING/WRAPPING_UP/ROLLING_OVER), dedicated handoff_file path, and remaining wrap-up grace calls.",
    {},
    [],
    ({ config, store }) => buildLeaseBudgetView(config, store, process.env["HUNGRY_AGENTS_LEASE_ID"] ?? null),
  ),
  tool(
    "checkpoint_handoff",
    "Hand this session off: save a summary of completed work, open diffs and next steps. Once your turn ends, a session near its quota limit moves to another account on its own. Call this rather than telling the user you have to stop. When the user asks to rotate, move or switch to a new session or account, call it with move=true and end your turn. When the task is finished, call it with done=true instead of a summary.",
    {
      summary_markdown: {
        type: "string",
        description:
          "Required unless done. Concise markdown summary covering goal, completed changes, test status, and exact next step for the incoming agent.",
      },
      move: {
        ...yesNo,
        description: "Start a new session when this turn ends, even if this account is not near its limit.",
      },
      done: {
        ...yesNo,
        description: "The task is finished, so the session ends when its quota runs out rather than moving.",
      },
    },
    [],
    checkpointHandoff,
  ),
  tool(
    "recommend_next",
    "Select the best healthy account and CLI harness for a new or rolled-over task at the requested capability tier (max, high, medium, low).",
    { tier: oneOf(CAPABILITY_TIERS, "Capability tier (max, high, medium, low).") },
    [],
    (call) => routeWorkForTier(call.config, call.store, call.paths, { tier: tierOf(call), emitScope: false }),
  ),
  tool(
    "post_to_parent",
    "Append a child→parent orchestration message (status or result). A result or question wakes an idle Claude Code parent; other parents see it on their next hook.",
    { body: text, kind: oneOf(["status", "result", "question"]), outcome: oneOf(RESULT_OUTCOMES) },
    ["body"],
    ({ args, store, paths }) =>
      runAgentsPost(store, paths, {
        body: requireText(args, "body"),
        kind: args["kind"] as MessageKind | undefined,
        outcome: args["outcome"] as ResultOutcome | undefined,
      }),
  ),
  tool(
    "send_to_child",
    "Append a parent→child orchestration message (context or nudge). Requires the child lease id from spawn.",
    { child_lease_id: text, body: text, kind: oneOf(["context", "nudge"]) },
    ["child_lease_id", "body"],
    ({ args, store, paths }) =>
      runAgentsSend(store, paths, {
        to_lease_id: requireText(args, "child_lease_id"),
        body: requireText(args, "body"),
        kind: args["kind"] as MessageKind | undefined,
      }),
  ),
  tool(
    "close_child",
    "End a child session and close its terminal window. Call once you have accepted the child's result. Without a posted result, or with its own children still running, requires force.",
    { child_lease_id: text, force: yesNo },
    ["child_lease_id"],
    ({ args, store, paths }) =>
      closeChild(store, paths, { child_lease_id: requireText(args, "child_lease_id"), force: args["force"] === true }),
  ),
  tool(
    "children_status",
    "List child sessions under this orchestration root with suspicion heuristics (heartbeat, IPC, liveness).",
    {},
    [],
    ({ store, paths }) => runAgentsStatus(store, paths, {}),
  ),
  tool(
    "spawn_child",
    "Start a quota-routed child session under the current parent lease (orchestration spawn).",
    {
      tier: oneOf(CAPABILITY_TIERS),
      cli: oneOf(HARNESS_IDS),
      prompt: text,
      terminal_backend: text,
      detach: yesNo,
      interactive: yesNo,
      headless: yesNo,
      focus: yesNo,
      label: text,
    },
    [],
    (call) => {
      const textArg = (name: string) => (typeof call.args[name] === "string" ? (call.args[name] as string) : undefined);
      const flagArg = (name: string) => (typeof call.args[name] === "boolean" ? (call.args[name] as boolean) : undefined);
      return runSpawn(
        {
          tier: tierOf(call),
          cli: call.args["cli"] as HarnessId | undefined,
          prompt: textArg("prompt"),
          terminal_backend: textArg("terminal_backend"),
          detach: call.args["detach"] === true,
          interactive: flagArg("interactive"),
          headless: flagArg("headless"),
          focus: flagArg("focus"),
          label: textArg("label"),
        },
        call.paths,
      );
    },
  ),
];

/** What `tools/list` answers. */
export const MCP_TOOLS = TOOLS.map(({ run, ...listed }) => listed);

export async function handleMcpToolCall(
  name: string,
  args: Record<string, unknown>,
  paths: HungryPaths = resolveHungryPaths(),
): Promise<unknown> {
  const found = TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(`Unknown tool: ${name}`);
  return found.run({ args, config: loadConfig(paths), store: new FsStateStore(paths), paths });
}
