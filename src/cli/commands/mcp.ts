import { loadConfig } from "../../config/schema.js";
import { mcpStatus } from "../../mcp/inspect.js";
import { MCP_ADD_EXAMPLES, parseMcpAdd } from "../../mcp/add-args.js";
import { signIn, openBrowser, SharedOAuth } from "../../mcp/oauth.js";
import { addSharedServer, authDirFor, defaultTags, scopeLabel, sharedEntries } from "../../mcp/registry.js";
import { loadSharedMcp, saveSharedMcp, SharedMcpServer, sharedMcpPath } from "../../mcp/shared.js";
import { parseTagList } from "../../project/scope.js";
import { HungryPaths } from "../../paths.js";
import { argvWantsHelp } from "../subcommand-help.js";

const HELP = `hungry-agents mcp — MCP servers shared by every agent harness

Usage:
  hungry-agents mcp add <name> (--url <url> | -- <command...>) [--tags <t>] [--force] [--dry-run]
  hungry-agents mcp list [--json]
  hungry-agents mcp status [--json]     What each signed-in account actually gets
  hungry-agents mcp login <name> [--tags <t>]
  hungry-agents mcp remove <name> [--tags <t>] [--dry-run]

Sessions started through hungry-agents on claude, agy, grok and opencode get
these servers. Sessions already running pick them up when restarted. You sign in
to a remote server once; a browser opens for it. You can also just ask an agent:
"add the Linear MCP".

Options for add:
  --url <url>              Remote server
  --transport <http|sse>   Default http
  --header "Name: value"   Header for a remote server (repeatable)
  --env KEY=value          Environment for a command server (repeatable)
  --tags <a,b|none>        Which accounts see it (default: by project tags)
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

  const label = (tags: string[]) => (tags.length ? ` [${tags.join(",")}]` : "");
  const tagsFlag = (): string[] | undefined => {
    const at = args.indexOf("--tags");
    return at === -1 ? undefined : parseTagList(args[at + 1] === "none" ? "" : (args[at + 1] ?? "")).sort();
  };
  /** The one shared entry a name means, asking for --tags when it means several. */
  const find = () => {
    const name = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "--tags");
    if (!name) throw new Error(`No server name given.\n  hungry-agents mcp ${verb} <name>\n  See names: hungry-agents mcp list`);
    const wanted = tagsFlag();
    const found = sharedEntries(servers).filter((e) => e.name === name && (!wanted || e.tags.join() === wanted.join()));
    if (found.length > 1) {
      const choices = found.map((e) => `--tags ${e.tags.join(",") || "none"}`).join("  or  ");
      throw new Error(`"${name}" exists more than once. Add ${choices}`);
    }
    return { name, entry: found[0] };
  };

  if (verb === "list") {
    const entries = sharedEntries(servers);
    if (args.includes("--json")) {
      // Header and env values are usually secrets: show which exist, not what they are.
      const hide = (r?: Record<string, string>) => r && Object.fromEntries(Object.keys(r).map((k) => [k, "***"]));
      say(JSON.stringify(entries.map(({ name, tags, server }) => ({ name, tags, ...server, headers: hide(server.headers), env: hide(server.env) })), null, 2));
    } else if (entries.length === 0) {
      say(`No shared MCP servers. Add one with:\n${MCP_ADD_EXAMPLES}`);
    } else {
      for (const { name, tags, server } of entries) {
        const signedOut = server.auth === "oauth" && !new SharedOAuth(server.url!, authDirFor(paths, tags)).tokens();
        say(`${name}${label(tags)}\t${target(server)}${signedOut ? `\tneeds sign-in: hungry-agents mcp login ${name}` : ""}`);
      }
    }
    return true;
  }

  if (verb === "login") {
    const { name, entry } = find();
    if (!entry?.server.url) throw new Error(`"${name}" is not a shared remote server.\n  See names: hungry-agents mcp list`);
    await signIn(entry.server.url, authDirFor(paths, entry.tags), (url) => {
      say(`Opening your browser. If it does not open, visit:\n${url}`);
      openBrowser(url);
    });
    say(`signed in: ${name} for ${scopeLabel(entry.tags)}`);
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
    const { name, server, force, dryRun, tags = defaultTags(paths) } = parseMcpAdd(args);
    if (dryRun) {
      say(`would add: ${name}\t${target(server)} for ${scopeLabel(tags)}\nfile: ${sharedMcpPath(paths)}`);
      return true;
    }
    say(await addSharedServer(paths, { name, server, tags, force }));
    return true;
  }

  if (verb === "remove") {
    const { name, entry } = find();
    if (!entry) {
      say(`unchanged: ${name} is not a shared server`);
      return true;
    }
    const dryRun = args.includes("--dry-run");
    delete servers[entry.key];
    if (!dryRun) saveSharedMcp(paths, servers);
    say(`${dryRun ? "would remove" : "removed"}: ${name} (${scopeLabel(entry.tags)})`);
    return true;
  }

  throw new Error(`Unknown subcommand "mcp ${verb}". Use add, list, status, login or remove.\n  hungry-agents mcp --help`);
}
