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

const fail = (why: string): never => {
  throw new Error(`${why}\nExamples:\n${MCP_ADD_EXAMPLES}`);
};

interface GivenFlags {
  url?: string;
  transport?: string;
  headers: Record<string, string>;
  env: Record<string, string>;
  force: boolean;
  dryRun: boolean;
  tags?: string[];
}

/** Flags without a value. Every shared server is global, so a harness's scope flags change nothing. */
const SWITCHES: Record<string, Partial<GivenFlags>> = {
  "--force": { force: true },
  "--dry-run": { dryRun: true },
  "--global": {},
};

/** What each flag with a value sets. */
const VALUE_FLAGS: Record<string, (value: string, given: GivenFlags) => Partial<GivenFlags>> = {
  "--url": (url) => ({ url }),
  "--tags": (value) => ({ tags: value === "none" ? [] : parseTagList(value).sort() }),
  "--transport": (transport) => ({ transport }),
  "--header": (value, { headers }) => {
    const [k, v] = splitOnce(value, value.includes(":") ? ":" : "=");
    if (!k || v === undefined) return fail(`--header takes "Name: value".`);
    return { headers: { ...headers, [k.trim()]: v.trim() } };
  },
  "--env": (value, { env }) => {
    const [k, v] = splitOnce(value, "=");
    if (!k || v === undefined) return fail("--env takes KEY=value.");
    return { env: { ...env, [k]: v } };
  },
  "--scope": () => ({}),
};

const SHORT_FLAGS: Record<string, string> = { "-t": "--transport", "-H": "--header", "-e": "--env", "-s": "--scope" };

function readFlags(argv: string[]): { given: GivenFlags; positional: string[] } {
  const given: GivenFlags = { headers: {}, env: {}, force: false, dryRun: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    const [flag, inline] = arg.startsWith("--") ? splitOnce(arg, "=") : [arg, undefined];
    const name = SHORT_FLAGS[flag] ?? flag;
    const read = VALUE_FLAGS[name];
    const change = read
      ? read(inline ?? argv[++i] ?? fail(`${flag} needs a value.`), given)
      : (SWITCHES[name] ?? fail(`Unknown option ${flag}.`));
    Object.assign(given, change);
  }
  return { given, positional };
}

function buildServer(name: string, command: string[], { transport, headers, env, ...given }: GivenFlags): SharedMcpServer {
  let { url } = given;
  if (!url && command.length === 1 && /^https?:\/\//.test(command[0]!)) url = command.pop();
  if (url && command.length) fail("Give a URL or a command, not both.");
  if (!url && !command.length) fail(`No URL or command given for "${name}".`);
  if (transport && !["http", "sse", "stdio"].includes(transport)) fail(`Unknown transport "${transport}".`);
  const some = <T extends object>(field: string, value: T) => (Object.keys(value).length ? { [field]: value } : {});
  return url
    ? { url, ...(transport === "sse" ? { transport } : {}), ...some("headers", headers) }
    : { command: command[0]!, ...some("args", command.slice(1)), ...some("env", env) };
}

/**
 * Accepts the flags of the harnesses' own `mcp add` too, so a command meant for
 * one of them works with `hungry-agents` swapped in.
 */
export function parseMcpAdd(argv: string[]): McpAddArgs {
  const dashDash = argv.indexOf("--");
  const own = dashDash === -1 ? argv : argv.slice(0, dashDash);
  const rest = dashDash === -1 ? [] : argv.slice(dashDash + 1);
  const { given, positional } = readFlags(own);
  const name = positional.shift() ?? fail("No server name given.");
  if (!/^[A-Za-z0-9_-]+$/.test(name)) fail(`Server name "${name}" may only use letters, digits, - and _.`);
  if (name === "hungry-agents") fail(`"hungry-agents" is reserved for the built-in server.`);
  const server = buildServer(name, [...positional, ...rest], given);
  const { force, dryRun, tags } = given;
  return { name, server, force, dryRun, ...(tags ? { tags } : {}) };
}

function splitOnce(text: string, sep: string): [string, string | undefined] {
  const at = text.indexOf(sep);
  return at === -1 ? [text, undefined] : [text.slice(0, at), text.slice(at + 1)];
}
