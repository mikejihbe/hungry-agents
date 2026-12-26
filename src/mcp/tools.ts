import { loadConfig } from "../config/schema.js";
import { writeExplicitHandoff } from "../handoff/fallback.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { parseMcpAdd } from "./add-args.js";
import { addSharedServer, defaultTags } from "./registry.js";
import {
  runAgentsPost,
  runAgentsSend,
  runAgentsStatus,
} from "../orchestration/agents-cli.js";
import { closeChild } from "../orchestration/close.js";
import { MESSAGE_KINDS, RESULT_OUTCOMES } from "../orchestration/types.js";
import { buildLeaseBudgetView } from "../session/lease-budget-view.js";
import { routeWorkForTier } from "../session/routed-launcher.js";
import { FsStateStore } from "../state/fs-store.js";
import { CAPABILITY_TIERS, CapabilityTier } from "../types.js";

export const MCP_TOOLS = [
  {
    name: "add_mcp_server",
    description:
      "Add an MCP server for every agent and account. Use this whenever asked to add, install or connect an MCP server, instead of `claude mcp add` or editing a config. Give the server's official URL, or the command that runs it. A browser opens if it needs a sign-in; never ask the user for tokens.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short name, e.g. linear" },
        url: { type: "string", description: "Remote server URL" },
        command: { type: "string", description: "For a local server: the program to run" },
        args: { type: "array", items: { type: "string" } },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "budget_status",
    description:
      "Return this agent session's live quota utilization, pace-corridor ceiling, lease state (ACTIVE/DRAINING/WRAPPING_UP/FUSED), dedicated handoff_file path, and remaining wrap-up grace calls.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "checkpoint_handoff",
    description:
      "Hand this session off: save a summary of completed work, open diffs and next steps. Once your turn ends, a session near its quota limit moves to another account on its own. Call this rather than telling the user you have to stop. When the user asks to rotate, move or switch to a new session or account, call it with move=true and end your turn.",
    inputSchema: {
      type: "object",
      properties: {
        summary_markdown: {
          type: "string",
          description:
            "Concise markdown summary covering goal, completed changes, test status, and exact next step for the incoming agent.",
        },
        move: {
          type: "boolean",
          description:
            "Start a new session when this turn ends, even if this account is not near its limit.",
        },
      },
      required: ["summary_markdown"],
      additionalProperties: false,
    },
  },
  {
    name: "recommend_next",
    description:
      "Select the best healthy account and CLI harness for a new or rolled-over task at the requested capability tier (max, high, medium, low).",
    inputSchema: {
      type: "object",
      properties: {
        tier: {
          type: "string",
          enum: [...CAPABILITY_TIERS],
          description: "Capability tier (max, high, medium, low).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "post_to_parent",
    description:
      "Append a child→parent orchestration message (status or result). A result or question wakes an idle Claude Code parent; other parents see it on their next hook.",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string" },
        kind: { type: "string", enum: ["status", "result", "question"] },
        outcome: { type: "string", enum: [...RESULT_OUTCOMES] },
      },
      required: ["body"],
      additionalProperties: false,
    },
  },
  {
    name: "send_to_child",
    description:
      "Append a parent→child orchestration message (context or nudge). Requires the child lease id from spawn.",
    inputSchema: {
      type: "object",
      properties: {
        child_lease_id: { type: "string" },
        body: { type: "string" },
        kind: { type: "string", enum: ["context", "nudge"] },
      },
      required: ["child_lease_id", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "close_child",
    description:
      "End a child session and close its terminal window. Call once you have accepted the child's result. Without a posted result, or with its own children still running, requires force.",
    inputSchema: {
      type: "object",
      properties: {
        child_lease_id: { type: "string" },
        force: { type: "boolean" },
      },
      required: ["child_lease_id"],
      additionalProperties: false,
    },
  },
  {
    name: "children_status",
    description:
      "List child sessions under this orchestration root with suspicion heuristics (heartbeat, IPC, liveness).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "spawn_child",
    description:
      "Start a quota-routed child session under the current parent lease (orchestration spawn).",
    inputSchema: {
      type: "object",
      properties: {
        tier: { type: "string", enum: [...CAPABILITY_TIERS] },
        cli: {
          type: "string",
          enum: ["claude", "grok", "agy", "cursor", "opencode"],
        },
        prompt: { type: "string" },
        terminal_backend: { type: "string" },
        detach: { type: "boolean" },
        interactive: { type: "boolean" },
        headless: { type: "boolean" },
        focus: { type: "boolean" },
        label: { type: "string" },
      },
      additionalProperties: false,
    },
  },
] as const;

export async function handleMcpToolCall(
  name: string,
  args: Record<string, unknown>,
  paths: HungryPaths = resolveHungryPaths(),
): Promise<unknown> {
  const config = loadConfig(paths);
  const store = new FsStateStore(paths);

  if (name === "add_mcp_server") {
    const argv = [String(args.name ?? "")];
    if (args.url) argv.push("--url", String(args.url));
    else if (args.command) argv.push("--", String(args.command), ...((args.args as string[]) ?? []));
    const added = parseMcpAdd(argv);
    return addSharedServer(paths, { name: added.name, server: added.server, tags: defaultTags(paths) });
  }

  if (name === "budget_status") {
    const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID ?? null;
    return buildLeaseBudgetView(config, store, leaseId);
  }

  if (name === "checkpoint_handoff") {
    const summary = String(args.summary_markdown ?? "").trim();
    if (!summary) {
      throw new Error("summary_markdown must be non-empty");
    }
    const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID ?? null;
    const lease = leaseId
      ? store.getLease(leaseId)
      : store.createLease({
          account_id: process.env.HUNGRY_AGENTS_ACCOUNT_ID ?? "unmanaged",
          cli: "claude",
          tier: config.defaults.default_tier,
          pid: process.pid,
          worktree_path: process.cwd(),
          grace_remaining: 0,
        });
    if (!lease) {
      throw new Error(`Lease "${leaseId}" not found`);
    }
    const res = writeExplicitHandoff({
      store,
      lease,
      summaryMarkdown: summary,
      move: args.move === true,
    });
    return {
      ok: true,
      lease_id: lease.lease_id,
      handoff_path: res.handoffPath,
      next: res.next,
    };
  }

  if (name === "recommend_next") {
    const tier =
      (args.tier as CapabilityTier | undefined) ?? config.defaults.default_tier;
    return routeWorkForTier(config, store, paths, {
      tier,
      emitScope: false,
    });
  }

  if (name === "post_to_parent") {
    const body = String(args.body ?? "").trim();
    if (!body) throw new Error("body must be non-empty");
    const kind = args.kind as (typeof MESSAGE_KINDS)[number] | undefined;
    return runAgentsPost(store, paths, {
      body,
      kind: kind ?? "status",
      outcome: args.outcome as (typeof RESULT_OUTCOMES)[number] | undefined,
    });
  }

  if (name === "send_to_child") {
    const child = String(args.child_lease_id ?? "").trim();
    const body = String(args.body ?? "").trim();
    if (!child || !body) {
      throw new Error("child_lease_id and body are required");
    }
    const kind = args.kind as (typeof MESSAGE_KINDS)[number] | undefined;
    return runAgentsSend(store, paths, {
      to_lease_id: child,
      body,
      kind: kind ?? "context",
    });
  }

  if (name === "spawn_child") {
    const tier =
      (args.tier as CapabilityTier | undefined) ?? config.defaults.default_tier;
    const prompt = typeof args.prompt === "string" ? args.prompt : undefined;
    const cli = args.cli as import("../types.js").HarnessId | undefined;
    const { runSpawn } = await import("../orchestration/spawn.js");
    return runSpawn(
      {
        tier,
        cli,
        prompt,
        terminal_backend:
          typeof args.terminal_backend === "string"
            ? args.terminal_backend
            : undefined,
        detach: args.detach === true,
        interactive:
          typeof args.interactive === "boolean" ? args.interactive : undefined,
        headless:
          typeof args.headless === "boolean" ? args.headless : undefined,
        focus: typeof args.focus === "boolean" ? args.focus : undefined,
        label: typeof args.label === "string" ? args.label : undefined,
      },
      paths,
    );
  }

  if (name === "close_child") {
    const child = String(args.child_lease_id ?? "").trim();
    if (!child) throw new Error("child_lease_id is required");
    return closeChild(store, paths, {
      child_lease_id: child,
      force: args.force === true,
    });
  }

  if (name === "children_status") {
    return runAgentsStatus(store, paths, {});
  }

  throw new Error(`Unknown tool: ${name}`);
}