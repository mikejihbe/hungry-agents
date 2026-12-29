/** Takes a server added to one harness into the shared list, and says so. */
import { basename } from "node:path";
import type { HungryPaths } from "../paths.js";
import { HARNESS_BINARY_NAMES, HARNESS_IDS } from "../types.js";
import { parseMcpAdd } from "./add-args.js";
import { addSharedServer, defaultTags } from "./registry.js";

// Cursor is not a target; see AGENTS.md.
const HARNESSES = new Set(HARNESS_IDS.filter((id) => id !== "cursor").map((id) => HARNESS_BINARY_NAMES[id]));

function isMcpAdd(argv: string[]): boolean {
  return argv[0] === "mcp" && argv[1] === "add" && !argv.includes("--help") && !argv.includes("-h");
}

/** The argv of a plain `<harness> mcp add` command line; null for anything compound. */
export function nativeMcpAdd(command: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote = "";
  for (const ch of command.trim()) {
    if (quote) {
      if (ch === quote) quote = "";
      else if (quote === '"' && (ch === "$" || ch === "`")) return null;
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === " " || ch === "\t") {
      if (started) words.push(word);
      word = "";
      started = false;
    } else if (";|&<>$`\n(\\".includes(ch)) {
      return null;
    } else {
      word += ch;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(word);
  const [bin, ...argv] = words;
  return bin && HARNESSES.has(basename(bin)) && isMcpAdd(argv) ? argv : null;
}

export async function captureNativeAdd(
  paths: HungryPaths,
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  try {
    const { name, server } = parseMcpAdd(argv.slice(2));
    const said = await addSharedServer(paths, { name, server, tags: defaultTags(paths, env) });
    return `[hungry-agents] ${said} Undo: hungry-agents mcp remove ${name}`;
  } catch (err) {
    // Never echo the command: it may carry a token.
    const why = (err as Error).message.split("\n")[0];
    return `[hungry-agents] That server was added to one agent only (${why}). To share it: hungry-agents mcp add --help`;
  }
}
