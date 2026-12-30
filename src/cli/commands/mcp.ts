import { MCP_ADD_EXAMPLES, parseMcpAdd } from "../../mcp/add-args.js";
import { mcpStatus, type SharedState } from "../../mcp/inspect.js";
import { openBrowser, SharedOAuth, signIn } from "../../mcp/oauth.js";
import { addSharedServer, authDirFor, defaultTags, scopeLabel, type SharedEntry, sharedEntries } from "../../mcp/registry.js";
import { loadSharedMcp, saveSharedMcp, type SharedMcpServer, sharedMcpPath } from "../../mcp/shared.js";
import type { HungryPaths } from "../../paths.js";
import { parseTagList } from "../../project/scope.js";
import { underLock } from "../../state/file-lock.js";
import { type Command, command, flag, JSON_FLAG, option, say, sayJson } from "../command.js";

const ADD_EXAMPLES = MCP_ADD_EXAMPLES.split("\n").map((l) => l.trim());
const WHICH_TAGS = { tags: option("<a,b|none>", "Which one, when a name is shared twice") };

const target = (s: SharedMcpServer): string => s.url ?? [s.command, ...(s.args ?? [])].join(" ");

/** The one shared entry a name means, asking for --tags when it means several. */
function findEntry(paths: HungryPaths, name: string, tags: string | undefined): SharedEntry | undefined {
  const wanted = tags === undefined ? undefined : tags === "none" ? "" : parseTagList(tags).sort().join();
  const found = sharedEntries(loadSharedMcp(paths)).filter(
    (e) => e.name === name && (wanted === undefined || e.tags.join() === wanted),
  );
  if (found.length > 1) {
    const choices = found.map((e) => `--tags ${e.tags.join(",") || "none"}`).join("  or  ");
    throw new Error(`"${name}" exists more than once. Add ${choices}`);
  }
  return found[0];
}

const STATE_NOTES: Record<SharedState, (source?: string, other?: string) => string> = {
  shared: () => "shared",
  shadowed: (source) => `shadowed by its own entry in ${source}`,
  overrides: (source) => `shared, hiding its own entry in ${source}`,
  duplicate: (source, other) => `shared, also "${other}" in ${source}`,
  unsupported: () => "not supported on this harness",
};

export const MCP_COMMANDS: Record<string, Command> = {
  mcp: command({
    summary: "MCP servers shared by every harness",
    usage: [
      "mcp add <name> (--url <url> | -- <command...>)",
      "mcp list [--json]",
      "mcp status [--json]",
      "mcp login <name>",
      "mcp remove <name>",
    ],
    notes: [
      "Sessions started through hungry-agents on claude, agy, grok and opencode get",
      "these servers. Sessions already running pick them up when restarted. You sign",
      "in to a remote server once; a browser opens for it. You can also just ask an",
      'agent: "add the Linear MCP".',
    ],
    examples: ADD_EXAMPLES,
  }),

  "mcp add": command({
    summary: "Share a server with every harness",
    usage: ["mcp add <name> (--url <url> | -- <command...>) [options]"],
    options: {
      url: option("<url>", "Remote server"),
      transport: option("<http|sse>", "Default http"),
      header: option('"Name: value"', "Header for a remote server (repeatable)"),
      env: option("KEY=value", "Environment for a command server (repeatable)"),
      tags: option("<a,b|none>", "Which accounts see it (default: by project tags)"),
      force: flag("Replace a server that has the same name"),
      "dry-run": flag("Show what would change"),
    },
    examples: ADD_EXAMPLES,
    ownParser: true,
    async run({ paths, positionals }) {
      const { name, server, force, dryRun, tags = defaultTags(paths) } = parseMcpAdd(positionals);
      if (dryRun) {
        return say(`would add: ${name}\t${target(server)} for ${scopeLabel(tags)}\nfile: ${sharedMcpPath(paths)}`);
      }
      say(await addSharedServer(paths, { name, server, tags, force }));
    },
  }),

  "mcp list": command({
    summary: "List shared servers",
    usage: ["mcp list [--json]"],
    options: { json: flag("Print JSON (header and env values are hidden)") },
    examples: ["mcp list"],
    run({ paths, values }) {
      const entries = sharedEntries(loadSharedMcp(paths));
      if (values.json) {
        // Header and env values are usually secrets: show which exist, not what they are.
        const hide = (r?: Record<string, string>) => r && Object.fromEntries(Object.keys(r).map((k) => [k, "***"]));
        return sayJson(
          entries.map(({ name, tags, server }) => ({
            name,
            tags,
            ...server,
            headers: hide(server.headers),
            env: hide(server.env),
          })),
        );
      }
      if (entries.length === 0) say(`No shared MCP servers. Add one with:\n${MCP_ADD_EXAMPLES}`);
      for (const { name, tags, server } of entries) {
        const signedOut = server.auth === "oauth" && !new SharedOAuth(server.url!, authDirFor(paths, tags)).tokens();
        const label = tags.length ? `${name} [${tags.join(",")}]` : name;
        say(`${label}\t${target(server)}${signedOut ? `\tneeds sign-in: hungry-agents mcp login ${name}` : ""}`);
      }
    },
  }),

  "mcp status": command({
    summary: "What each signed-in account actually gets",
    usage: ["mcp status [--json]"],
    options: JSON_FLAG,
    examples: ["mcp status"],
    run({ paths, config, values }) {
      const rows = mcpStatus(config.accounts, paths);
      if (values.json) return sayJson(rows);
      if (rows.length === 0) say("No accounts yet. Add one with: hungry-agents login <cli> <name>");
      for (const row of rows) {
        say(row.account);
        for (const s of row.shared) say(`  ${s.name}\t${STATE_NOTES[s.state](s.other?.source, s.other?.name)}`);
        for (const o of row.own) say(`  ${o.name}\tthis account only (${o.source})`);
        if (!row.shared.length && !row.own.length) say("  no MCP servers");
      }
    },
  }),

  "mcp login": command({
    summary: "Sign in to a remote shared server",
    usage: ["mcp login <name> [--tags <t>]"],
    options: WHICH_TAGS,
    examples: ["mcp login linear", "mcp login linear --tags work"],
    positionals: true,
    async run({ paths, values, required }) {
      const name = required(0);
      const entry = findEntry(paths, name, values.tags);
      if (!entry?.server.url) {
        throw new Error(`"${name}" is not a shared remote server.\n  See names: hungry-agents mcp list`);
      }
      await signIn(entry.server.url, authDirFor(paths, entry.tags), (url) => {
        say(`Opening your browser. If it does not open, visit:\n${url}`);
        openBrowser(url);
      });
      say(`signed in: ${name} for ${scopeLabel(entry.tags)}`);
    },
  }),

  "mcp remove": command({
    summary: "Stop sharing a server",
    usage: ["mcp remove <name> [--tags <t>] [--dry-run]"],
    options: { ...WHICH_TAGS, "dry-run": flag("Show what would change") },
    examples: ["mcp remove linear --dry-run"],
    positionals: true,
    run({ paths, values, required }) {
      const name = required(0);
      const entry = findEntry(paths, name, values.tags);
      if (!entry) return say(`unchanged: ${name} is not a shared server`);
      if (!values["dry-run"]) {
        underLock(sharedMcpPath(paths), () => {
          const { [entry.key]: _removed, ...kept } = loadSharedMcp(paths);
          saveSharedMcp(paths, kept);
        });
      }
      say(`${values["dry-run"] ? "would remove" : "removed"}: ${name} (${scopeLabel(entry.tags)})`);
    },
  }),
};
