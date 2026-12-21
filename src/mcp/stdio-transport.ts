import { MCP_TOOLS, handleMcpToolCall } from "./tools.js";

export interface McpRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export async function handleMcpRpcMessage(
  msg: McpRpcRequest,
  useContentLength: boolean,
  send: (payload: Record<string, unknown>) => void,
): Promise<void> {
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
      send({ id: msg.id, result: { tools: MCP_TOOLS } });
      return;
    }

    if (msg.method === "tools/call") {
      const toolName = String(msg.params?.name ?? "");
      const toolArgs =
        (msg.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const data = await handleMcpToolCall(toolName, toolArgs);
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

export function startMcpStdioServer(): void {
  let rawBuf: Buffer = Buffer.alloc(0);
  let detectedContentLength: boolean | null = null;

  const send = (payload: Record<string, unknown>, useContentLength: boolean) => {
    const json = JSON.stringify({ jsonrpc: "2.0", ...payload });
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(json + "\n");
    }
  };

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
          void handleMcpRpcMessage(
            JSON.parse(bodyStr) as McpRpcRequest,
            true,
            (p) => send(p, true),
          );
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
          void handleMcpRpcMessage(
            JSON.parse(line) as McpRpcRequest,
            false,
            (p) => send(p, false),
          );
        } catch {
          // ignore malformed line
        }
      }
    }
  });
}