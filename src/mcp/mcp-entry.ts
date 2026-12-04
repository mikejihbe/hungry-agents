import { loadConfig } from "../config/schema.js";
import { StateStore } from "../db/store.js";
import { writeExplicitHandoff } from "../handoff/fallback.js";
import { resolveHungryPaths } from "../paths.js";
import { evaluateAccountWindows, selectAccount } from "../scheduler/engine.js";
import { CapabilityTier, CAPABILITY_TIERS } from "../types.js";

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
      "Return this agent session's live quota utilization, pace-corridor ceiling, lease state (ACTIVE/DRAINING/WRAPPING_UP/FUSED), and remaining wrap-up grace calls.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "checkpoint_handoff",
    description:
      "Write .hungry-agents/handoff.md with a structured summary of completed work, open diffs, and next steps before stopping due to quota limits.",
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
];

function handleToolCall(
  name: string,
  args: Record<string, unknown>,
): unknown {
  const paths = resolveHungryPaths();
  const config = loadConfig(paths);
  const store = new StateStore(paths.dbFile);
  try {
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
        : {
            lease_id: "unmanaged",
            account_id: process.env.HUNGRY_AGENTS_ACCOUNT_ID ?? "unknown",
            cli: "claude" as const,
            tier: config.defaults.default_tier,
            model_id: null,
            pid: process.pid,
            host: "local",
            worktree_path: process.cwd(),
            orca_handle: null,
            state: "DRAINING" as const,
            grace_remaining: 0,
            started_at_ms: Date.now(),
            heartbeat_at_ms: Date.now(),
            ended_at_ms: null,
            exit_code: null,
          };
      if (!lease) {
        throw new Error(`Lease "${leaseId}" not found`);
      }
      const rec = writeExplicitHandoff({
        store,
        lease,
        summaryMarkdown: summary,
      });
      return {
        ok: true,
        handoff_id: rec.handoff_id,
        handoff_path: rec.handoff_path,
      };
    }

    if (name === "recommend_next") {
      const tier = (args.tier as CapabilityTier | undefined) ?? config.defaults.default_tier;
      const res = selectAccount(config, store, {
        tier,
        worktreePath: process.cwd(),
        surface: "mcp",
      });
      return res;
    }

    throw new Error(`Unknown tool: ${name}`);
  } finally {
    store.close();
  }
}

function handleRpcMessage(
  msg: RpcRequest,
  useContentLength: boolean,
): void {
  const send = (payload: Record<string, unknown>) => {
    const json = JSON.stringify({ jsonrpc: "2.0", ...payload });
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(json + "\n");
    }
  };

  if (msg.id === undefined || msg.id === null) {
    // Notification (e.g., notifications/initialized) -> no response
    return;
  }

  try {
    if (msg.method === "initialize") {
      const clientProto =
        (msg.params?.protocolVersion as string | undefined) ?? "2024-11-05";
      send({
        id: msg.id,
        result: {
          protocolVersion: clientProto,
          capabilities: { tools: {} },
          serverInfo: { name: "hungry-agents", version: "0.1.0" },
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
      const data = handleToolCall(toolName, toolArgs);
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
        const preview = rawBuf.toString("utf8", 0, Math.min(32, rawBuf.length)).trimStart();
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
          handleRpcMessage(JSON.parse(bodyStr) as RpcRequest, true);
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
          handleRpcMessage(JSON.parse(line) as RpcRequest, false);
        } catch {
          // ignore malformed line
        }
      }
    }
  });
}

startMcpStdioServer();
