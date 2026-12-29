/** `--help` output and command lookup, both read from the command table. */
import { VERSION } from "../types.js";
import { parseArgs } from "node:util";
import type { HungryPaths } from "../paths.js";
import { type Command, Invocation, type OptionSpecs, type OptionValues } from "./command.js";
import { ACCOUNT_COMMANDS } from "./commands/account.js";
import { AGENT_COMMANDS } from "./commands/agents.js";
import { LOGIN_COMMANDS } from "./commands/login.js";
import { MAINTENANCE_COMMANDS } from "./commands/maintenance.js";
import { MCP_COMMANDS } from "./commands/mcp.js";
import { PROJECT_COMMANDS } from "./commands/project.js";
import { SESSION_COMMANDS } from "./commands/session.js";
import { TELEMETRY_COMMANDS } from "./commands/telemetry.js";

const GROUPS: Record<string, Record<string, Command>> = {
  "Accounts and policy": { ...LOGIN_COMMANDS, ...ACCOUNT_COMMANDS, ...PROJECT_COMMANDS },
  "MCP servers (shared by every harness)": MCP_COMMANDS,
  "Quota and scheduling": TELEMETRY_COMMANDS,
  "Sessions": SESSION_COMMANDS,
  "Parent and child sessions": AGENT_COMMANDS,
  "Setup and health": MAINTENANCE_COMMANDS,
};

/** Keyed by the words that select a command, e.g. "account set". */
export const COMMANDS: Record<string, Command> = Object.assign({}, ...Object.values(GROUPS));

const ALIASES: Record<string, string> = {
  list: "status",
  rm: "logout",
  remove: "logout",
  "config dump": "config show",
};

/** The most specific command named by the leading words of `words`. */
export function findHelpPage(words: string[]): string | null {
  for (let n = words.length; n > 0; n--) {
    const typed = words.slice(0, n).join(" ");
    const key = ALIASES[typed] ?? typed;
    if (Object.hasOwn(COMMANDS, key)) return key;
  }
  return null;
}

const run = (line: string): string => (line.startsWith("hungry-agents ") ? line : `hungry-agents ${line}`);
const block = (title: string, lines: string[]): string =>
  lines.length ? `\n${title}:\n${lines.map((l) => `  ${l}`).join("\n")}\n` : "";

export function renderHelpPage(key: string): string {
  const { summary, usage, options = {}, notes, examples } = COMMANDS[key]!;
  const optionLines = Object.entries(options).map(([name, spec]) => {
    const typed = spec.type === "string" ? `--${name} ${spec.arg}` : `--${name}`;
    return `${typed.padEnd(30)}  ${spec.help ?? ""}`.trimEnd();
  });
  return (
    `hungry-agents ${key} — ${summary}\n` +
    block("Usage", usage.map(run)) +
    block("Options", optionLines) +
    (notes ? `\n${notes.join("\n")}\n` : "") +
    block("Examples", examples.map(run))
  );
}

export function renderOverview(): string {
  const groups = Object.entries(GROUPS).map(([title, commands]) =>
    block(
      title,
      Object.entries(commands)
        .filter(([, command]) => command.run)
        .map(([key, { summary }]) => `${key.padEnd(22)} ${summary}`),
    ),
  );
  return (
    `hungry-agents v${VERSION} — Quota-paced multi-account agent scheduler\n` +
    `${block("Usage", ["hungry-agents <command> [options]"])}${groups.join("")}\n` +
    `Run "hungry-agents <command> --help" for its options and examples.\n`
  );
}

/** Splits off the arguments after `--`, which belong to the harness. */
function splitPassthrough(argv: string[]): [own: string[], passthrough: string[]] {
  const at = argv.indexOf("--");
  return at === -1 ? [argv, []] : [argv.slice(0, at), argv.slice(at + 1)];
}

/** The page to print for this command line, or null when it is not asking for help. */
export function helpRequest(argv: string[]): string | null {
  const [own] = splitPassthrough(argv);
  const words = own[0] === "help" ? own.slice(1) : own;
  const firstFlag = words.findIndex((a) => a.startsWith("-"));
  const key = findHelpPage(firstFlag === -1 ? words : words.slice(0, firstFlag));
  const bareGroup = own.length === 1 && key !== null && !COMMANDS[key]!.run;
  return own[0] === "help" || bareGroup || own.some((a) => a === "-h" || a === "--help") ? key : null;
}

export async function runCommand(paths: HungryPaths, argv: string[]): Promise<void> {
  const key = findHelpPage(argv);
  if (!key) throw new Error(`Unknown command "${argv[0]}". Run "hungry-agents --help".`);
  const command = COMMANDS[key]!;
  const args = argv.slice(key.split(" ").length);
  if (!command.run) {
    const subcommands = Object.keys(COMMANDS)
      .filter((k) => k.startsWith(`${key} `) && COMMANDS[k]!.run)
      .map((k) => k.slice(key.length + 1));
    const problem = args[0] ? `Unknown subcommand "${key} ${args[0]}"` : `"${key}" needs a subcommand`;
    throw new Error(`${problem}. Expected one of: ${subcommands.join(", ")}`);
  }
  const [own, passthrough] = command.passthrough ? splitPassthrough(args) : [args, []];
  const { values, positionals } = command.ownParser
    ? { values: {}, positionals: args }
    : parseArgs({ args: own, options: command.options ?? {}, allowPositionals: command.positionals ?? false });
  await command.run(
    new Invocation(paths, values as OptionValues<OptionSpecs>, positionals, passthrough, command.usage[0]),
  );
}

/** Append where to read up, when an error came from how the command was typed. */
export function withHelpPointer(err: unknown, argv: string[]): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  const misTyped =
    (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) ||
    /^(Usage:|Unknown |Invalid |Expected )|needs a subcommand|\brequires? (--|HUNGRY|an explicit)|\bCannot pass both\b|\bmust be /.test(message);
  if (!misTyped || message.includes("--help")) return message;
  const page = findHelpPage(argv);
  return `${message}\n  See: hungry-agents ${page ? `${page} ` : ""}--help`;
}
