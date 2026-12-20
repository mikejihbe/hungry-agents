import { loadConfig } from "../config/schema.js";
import { writeExplicitHandoff } from "../handoff/fallback.js";
import { resolveHungryPaths } from "../paths.js";
import { evaluateAccountWindows, selectAccount } from "../scheduler/engine.js";
import { ensureFreshProbesForRouting } from "../scheduler/probe-refresh.js";
import {
  runMailboxPost,
  runMailboxSend,
  runMailboxStatus,
} from "../orchestration/mailbox-cli.js";
import { MESSAGE_KINDS, RESULT_OUTCOMES } from "../orchestration/types.js";
import { FsStateStore } from "../state/fs-store.js";
import { CAPABILITY_TIERS, CapabilityTier } from "../types.js";

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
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
      "Write this session's dedicated per-lease handoff file with a structured summary of completed work, open diffs, and next steps before stopping due to quota limits.",
    inputSchema: {
      type: "object",
      properties: {
        summary_markdown: {
          type: "string",
          description:
            "Concise markdown summary covering goal, completed changes, test status, and exact next step for the incoming agent.",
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
      "Append a child→parent orchestration message (status or result). Unread mail is delivered to the parent on its next hook, not by polling.",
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
        cli: { type: "string", enum: ["claude", "grok", "agy", "cursor", "opencode"] },
        prompt: { type: "string" },
        terminal_backend: { type: "string" },
        detach: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
];

async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const paths = resolveHungryPaths();
  const config = loadConfig(paths);
  const store = new FsStateStore(paths);

  if (name === "budget_status") {
    const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID ?? null;
    const lease = leaseId ? store.getLease(leaseId) : null;
    if (!lease) {
      return {
        managed: false,
        note: "Session is not attached to an active hungry-agents lease.",
      };
    }
    const account = config.accounts.find((a) => a.id === lease.account_id);
    const windows = account
      ? evaluateAccountWindows(
          account,
          config.defaults,
          store,
          Date.now(),
          account.models[lease.tier]?.windows,
        )
      : [];
    return {
      managed: true,
      lease_id: lease.lease_id,
      account_id: lease.account_id,
      cli: lease.cli,
      tier: lease.tier,
      state: lease.state,
      grace_remaining: lease.grace_remaining,
      handoff_file: store.handoffFilePath(lease.lease_id),
      should_wrap_up_now:
        lease.state === "DRAINING" ||
        lease.state === "WRAPPING_UP" ||
        lease.state === "FUSED",
      windows,
    };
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
    });
    return {
      ok: true,
      lease_id: lease.lease_id,
      handoff_path: res.handoffPath,
    };
  }

  if (name === "recommend_next") {
    const tier =
      (args.tier as CapabilityTier | undefined) ?? config.defaults.default_tier;
    await ensureFreshProbesForRouting(config, store, paths);
    return selectAccount(config, store, {
      tier,
      worktreePath: process.cwd(),
    });
  }

  if (name === "post_to_parent") {
    const body = String(args.body ?? "").trim();
    if (!body) throw new Error("body must be non-empty");
    const kind = args.kind as (typeof MESSAGE_KINDS)[number] | undefined;
    return runMailboxPost(store, paths, {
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
    return runMailboxSend(store, paths, {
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
      },
      paths,
    );
  }

  if (name === "children_status") {
    return runMailboxStatus(store, paths, {});
  }

  throw new Error(`Unknown tool: ${name}`);
}

async function handleRpcMessage(
  msg: RpcRequest,
  useContentLength: boolean,
): Promise<void> {
  const send = (payload: Record<string, unknown>) => {
    const json = JSON.stringify({ jsonrpc: "2.0", ...payload });
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(json + "\n");
    }
  };

  if (msg.id === undefined || msg.id === null) return;

  try {
    if (msg.method === "initialize") {
      const clientProto =
        (msg.params?.protocolVersion as string | undefined) ?? "2024-11-05";
      send({
        id: msg.id,
        result: {
          protocolVersion: clientProto,
          capabilities: { tools: {} },
          serverInfo: { name: "hungry-agents", version: "0.4.0" },
        },
      });
      return;
    }

    if (msg.method === "ping") {
      send({ id: msg.id, result: {} });
      return;
    }

    if (msg.method === "tools/list") {
      send({ id: msg.id, result: { tools: TOOLS } });
      return;
    }

    if (msg.method === "tools/call") {
      const toolName = String(msg.params?.name ?? "");
      const toolArgs =
        (msg.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const data = await handleToolCall(toolName, toolArgs);
      send({
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        },
      });
      return;
    }

    send({
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    });
  } catch (err) {
    send({
      id: msg.id,
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      },
    });
  }
}

function startMcpStdioServer(): void {
  let rawBuf: Buffer = Buffer.alloc(0);
  let detectedContentLength: boolean | null = null;

  process.stdin.on("data", (chunk: Buffer) => {
    rawBuf = Buffer.concat([rawBuf, chunk]);

    while (rawBuf.length > 0) {
      if (detectedContentLength === null) {
        const preview = rawBuf
          .toString("utf8", 0, Math.min(32, rawBuf.length))
          .trimStart();
        if (preview.length === 0) return;
        detectedContentLength = /^content-length:/i.test(preview);
      }

      if (detectedContentLength) {
        const headerEnd = rawBuf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerStr = rawBuf.toString("utf8", 0, headerEnd);
        const match = /content-length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          rawBuf = rawBuf.subarray(headerEnd + 4);
          continue;
        }
        const bodyLen = Number(match[1]);
        const totalNeeded = headerEnd + 4 + bodyLen;
        if (rawBuf.length < totalNeeded) return;
        const bodyStr = rawBuf.toString("utf8", headerEnd + 4, totalNeeded);
        rawBuf = rawBuf.subarray(totalNeeded);
        try {
          void handleRpcMessage(JSON.parse(bodyStr) as RpcRequest, true);
        } catch {
          // ignore malformed packet
        }
      } else {
        const nlIdx = rawBuf.indexOf("\n");
        if (nlIdx === -1) return;
        const line = rawBuf.toString("utf8", 0, nlIdx).trim();
        rawBuf = rawBuf.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          void handleRpcMessage(JSON.parse(line) as RpcRequest, false);
        } catch {
          // ignore malformed line
        }
      }
    }
  });
}

startMcpStdioServer();
