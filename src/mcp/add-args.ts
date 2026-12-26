import { parseTagList } from "../project/scope.js";
import type { SharedMcpServer } from "./shared.js";

export interface McpAddArgs {
  name: string;
  server: SharedMcpServer;
  force: boolean;
  dryRun: boolean;
  /** Set by --tags; `none` means every agent. */
  tags?: string[];
}

export const MCP_ADD_EXAMPLES = `  hungry-agents mcp add linear --url https://mcp.linear.app/mcp
  hungry-agents mcp add api --url https://example.com/mcp --header "Authorization: Bearer <token>"
  hungry-agents mcp add files -- npx -y @modelcontextprotocol/server-filesystem .`;

/**
 * Accepts the flags of the harnesses' own `mcp add` too, so a command meant for
 * one of them works with `hungry-agents` swapped in.
 */
export function parseMcpAdd(argv: string[]): McpAddArgs {
  const dashDash = argv.indexOf("--");
  const own = dashDash === -1 ? argv : argv.slice(0, dashDash);
  const rest = dashDash === -1 ? [] : argv.slice(dashDash + 1);
  const positional: string[] = [];
  const headers: Record<string, string> = {};
  const env: Record<string, string> = {};
  let url: string | undefined;
  let transport: string | undefined;
  let force = false;
  let dryRun = false;
  let tags: string[] | undefined;

  const fail = (why: string): never => {
    throw new Error(`${why}\nExamples:\n${MCP_ADD_EXAMPLES}`);
  };

  for (let i = 0; i < own.length; i++) {
    const [flag, inline] = own[i]!.startsWith("--") ? splitOnce(own[i]!, "=") : [own[i]!, undefined];
    const value = (): string => inline ?? own[++i] ?? fail(`${flag} needs a value.`);
    if (flag === "--force") force = true;
    else if (flag === "--dry-run") dryRun = true;
    else if (flag === "--url") url = value();
    else if (flag === "--tags") {
      const raw = value();
      tags = raw === "none" ? [] : parseTagList(raw).sort();
    }
    else if (flag === "--transport" || flag === "-t") transport = value();
    else if (flag === "--header" || flag === "-H") {
      const raw = value();
      const [k, v] = splitOnce(raw, raw.includes(":") ? ":" : "=");
      if (!k || v === undefined) fail(`--header takes "Name: value".`);
      headers[k!.trim()] = v!.trim();
    } else if (flag === "--env" || flag === "-e") {
      const [k, v] = splitOnce(value(), "=");
      if (!k || v === undefined) fail("--env takes KEY=value.");
      env[k!] = v!;
    }
    // Every shared server is global, so a harness's scope flags change nothing.
    else if (flag === "--scope" || flag === "-s") value();
    else if (flag === "--global") continue;
    else if (flag.startsWith("-")) fail(`Unknown option ${flag}.`);
    else positional.push(flag);
  }

  const name = positional.shift() ?? fail("No server name given.");
  if (!/^[A-Za-z0-9_-]+$/.test(name)) fail(`Server name "${name}" may only use letters, digits, - and _.`);
  if (name === "hungry-agents") fail(`"hungry-agents" is reserved for the built-in server.`);
  const command = [...positional, ...rest];
  if (!url && command.length === 1 && /^https?:\/\//.test(command[0]!)) url = command.pop();
  if (url && command.length) fail("Give a URL or a command, not both.");
  if (!url && !command.length) fail(`No URL or command given for "${name}".`);
  if (transport && !["http", "sse", "stdio"].includes(transport)) fail(`Unknown transport "${transport}".`);

  const server: SharedMcpServer = url
    ? { url, ...(transport === "sse" ? { transport: "sse" } : {}) }
    : { command: command[0]!, ...(command.length > 1 ? { args: command.slice(1) } : {}) };
  if (url && Object.keys(headers).length) server.headers = headers;
  if (!url && Object.keys(env).length) server.env = env;
  return { name, server, force, dryRun, ...(tags ? { tags } : {}) };
}

function splitOnce(text: string, sep: string): [string, string | undefined] {
  const at = text.indexOf(sep);
  return at === -1 ? [text, undefined] : [text.slice(0, at), text.slice(at + 1)];
}
