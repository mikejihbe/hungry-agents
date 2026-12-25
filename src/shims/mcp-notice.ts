import type { HarnessId } from "../types.js";

const ADD_VERBS = new Set(["add", "add-json", "add-from-claude-desktop"]);

export function isMcpAdd(argv: string[]): boolean {
  return argv[0] === "mcp" && ADD_VERBS.has(argv[1] ?? "") && !argv.includes("--help") && !argv.includes("-h");
}

const quote = (arg: string): string =>
  /^[A-Za-z0-9_./:=@-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;

/** What to tell someone who just added a server to one harness only. */
export function mcpAddNotice(cli: HarnessId, argv: string[]): string {
  const rest = argv.slice(2);
  // Never echo tokens back into the terminal or its scrollback.
  const secret = rest.some((a) => /^(-H|-e|--header|--env)(=|$)/.test(a));
  const reusable = argv[1] === "add" && !secret && rest.length > 0;
  return [
    `[hungry-agents] That added the server to ${cli}'s own config only; other accounts and harnesses won't see it.`,
    "To add it for every agent:",
    reusable
      ? `  hungry-agents mcp add ${rest.map(quote).join(" ")}`
      : "  hungry-agents mcp add <name> --url <url>    (or: <name> -- <command...>; see hungry-agents mcp --help)",
  ].join("\n") + "\n";
}
