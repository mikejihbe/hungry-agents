import { VERSION } from "../types.js";
import { handleMcpToolCall, MCP_TOOLS } from "./tools.js";

interface McpRpcRequest {
  id?: string | number | null;
  method: string;
  params?: { protocolVersion?: string; name?: unknown; arguments?: Record<string, unknown> };
}

type Reply = { result: unknown } | { error: { code: number; message: string } };

async function answer({ method, params }: McpRpcRequest): Promise<Reply> {
  switch (method) {
    case "initialize":
      return {
        result: {
          protocolVersion: params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "hungry-agents", version: VERSION },
        },
      };
    case "ping":
      return { result: {} };
    case "tools/list":
      return { result: { tools: MCP_TOOLS } };
    case "tools/call":
      try {
        const data = await handleMcpToolCall(String(params?.name ?? ""), params?.arguments ?? {});
        return { result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] } };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { result: { isError: true, content: [{ type: "text", text: message }] } };
      }
    default:
      return { error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

const HEADER_END = "\r\n\r\n";

/** Takes the first complete message off the buffer; null until one has arrived. */
function takeMessage(buffer: Buffer, hasHeaders: boolean): { body: string; rest: Buffer } | null {
  const separator = hasHeaders ? HEADER_END : "\n";
  const end = buffer.indexOf(separator);
  if (end === -1) return null;
  const head = buffer.toString("utf8", 0, end);
  const start = end + separator.length;
  if (!hasHeaders) return { body: head, rest: buffer.subarray(start) };
  const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
  if (buffer.length < start + length) return null;
  return { body: buffer.toString("utf8", start, start + length), rest: buffer.subarray(start + length) };
}

/** Speaks both MCP framings, one JSON message a line or Content-Length headers, as the client does. */
export function startMcpStdioServer(): void {
  let buffer: Buffer = Buffer.alloc(0);
  let hasHeaders: boolean | undefined;

  const handle = async (body: string) => {
    let request: McpRpcRequest;
    try {
      request = JSON.parse(body) as McpRpcRequest;
    } catch {
      return; // malformed, or a blank line
    }
    if (request.id === undefined || request.id === null) return;
    const json = JSON.stringify({ jsonrpc: "2.0", id: request.id, ...(await answer(request)) });
    process.stdout.write(hasHeaders ? `Content-Length: ${Buffer.byteLength(json)}${HEADER_END}${json}` : `${json}\n`);
  };

  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    const opening = buffer.toString("utf8", 0, 32).trimStart();
    if (!opening) return;
    hasHeaders ??= /^content-length:/i.test(opening);
    for (let next = takeMessage(buffer, hasHeaders); next; next = takeMessage(buffer, hasHeaders)) {
      buffer = next.rest;
      void handle(next.body);
    }
  });
}
