import { isDeepStrictEqual } from "node:util";
import { loadConfig } from "../../config/schema.js";
import { mcpStatus } from "../../mcp/inspect.js";
import { MCP_ADD_EXAMPLES, parseMcpAdd } from "../../mcp/add-args.js";
import { loadSharedMcp, saveSharedMcp, SharedMcpServer, sharedMcpPath } from "../../mcp/shared.js";
import { HungryPaths } from "../../paths.js";
import { argvWantsHelp } from "../subcommand-help.js";

const HELP = `hungry-agents mcp — MCP servers shared by every agent harness

Usage:
  hungry-agents mcp add <name> (--url <url> | -- <command...>) [--force] [--dry-run]
  hungry-agents mcp list [--json]
  hungry-agents mcp status [--json]     What each signed-in account actually gets
  hungry-agents mcp remove <name> [--dry-run]

Sessions started through hungry-agents on claude, agy, grok and opencode get
these servers. Sessions already running pick them up when restarted. Some
remote servers ask you to sign in once per account.

Options for add:
  --url <url>              Remote server
  --transport <http|sse>   Default http
  --header "Name: value"   Header for a remote server (repeatable)
  --env KEY=value          Environment for a command server (repeatable)
  --force                  Replace a server that has the same name
  --dry-run                Show what would change

Examples:
${MCP_ADD_EXAMPLES}
`;

const target = (s: SharedMcpServer): string => s.url ?? [s.command, ...(s.args ?? [])].join(" ");

export async function tryMcpCommand(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
  if (subcmd !== "mcp") return false;
  const verb = rawArgv[1];
  const args = rawArgv.slice(2);
  const dashDash = args.indexOf("--");
  if (!verb || verb === "help" || argvWantsHelp([verb, ...args.slice(0, dashDash === -1 ? args.length : dashDash)])) {
    process.stdout.write(HELP);
    return true;
  }
  const say = (line: string): boolean => process.stdout.write(`${line}\n`);
  const servers = loadSharedMcp(paths);

  if (verb === "list") {
    if (args.includes("--json")) {
      // Header and env values are usually secrets: show which exist, not what they are.
      const hide = (r?: Record<string, string>) => r && Object.fromEntries(Object.keys(r).map((k) => [k, "***"]));
      say(JSON.stringify(Object.fromEntries(Object.entries(servers).map(([n, s]) => [n, { ...s, headers: hide(s.headers), env: hide(s.env) }])), null, 2));
    } else if (Object.keys(servers).length === 0) {
      say(`No shared MCP servers. Add one with:\n${MCP_ADD_EXAMPLES}`);
    } else {
      for (const [name, s] of Object.entries(servers)) say(`${name}\t${target(s)}`);
    }
    return true;
  }

  if (verb === "status") {
    const rows = mcpStatus(loadConfig(paths).accounts, paths);
    if (args.includes("--json")) {
      say(JSON.stringify(rows, null, 2));
      return true;
    }
    if (rows.length === 0) say("No accounts yet. Add one with: hungry-agents login <cli> <name>");
    const note = {
      shared: () => "shared",
      shadowed: (source: string) => `shadowed by its own entry in ${source}`,
      overrides: (source: string) => `shared, hiding its own entry in ${source}`,
      duplicate: (source: string, other: string) => `shared, also "${other}" in ${source}`,
      unsupported: () => "not supported on this harness",
    };
    for (const row of rows) {
      say(row.account);
      for (const s of row.shared) say(`  ${s.name}\t${note[s.state](s.other?.source ?? "", s.other?.name ?? "")}`);
      for (const o of row.own) say(`  ${o.name}\tthis account only (${o.source})`);
      if (!row.shared.length && !row.own.length) say("  no MCP servers");
    }
    return true;
  }

  if (verb === "add") {
    const { name, server, force, dryRun } = parseMcpAdd(args);
    const existing = servers[name];
    if (existing && isDeepStrictEqual(existing, server)) {
      say(`unchanged: ${name} is already added`);
      return true;
    }
    if (existing && !force) {
      throw new Error(`"${name}" already exists (${target(existing)}). To replace it, add --force.`);
    }
    if (!dryRun) saveSharedMcp(paths, { ...servers, [name]: server });
    say(`${dryRun ? "would add" : existing ? "replaced" : "added"}: ${name}\t${target(server)}\nfile: ${sharedMcpPath(paths)}`);
    return true;
  }

  if (verb === "remove") {
    const name = args.find((a) => !a.startsWith("-"));
    if (!name) throw new Error("No server name given.\n  hungry-agents mcp remove <name>\n  See names: hungry-agents mcp list");
    if (!servers[name]) {
      say(`unchanged: ${name} is not a shared server`);
      return true;
    }
    const dryRun = args.includes("--dry-run");
    delete servers[name];
    if (!dryRun) saveSharedMcp(paths, servers);
    say(`${dryRun ? "would remove" : "removed"}: ${name}`);
    return true;
  }

  throw new Error(`Unknown subcommand "mcp ${verb}". Use add, list, status or remove.\n  hungry-agents mcp --help`);
}
