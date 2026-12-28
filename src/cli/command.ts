/** What a CLI command is: its help page, its flags and its code, in one place. */
import { loadConfig } from "../config/schema.js";
import type { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import { CAPABILITY_TIERS, type CapabilityTier, HARNESS_IDS, type HarnessId, type HungryConfig } from "../types.js";

interface Flag {
  type: "boolean";
  help?: string | undefined;
}
interface Option {
  type: "string";
  arg: string;
  help?: string | undefined;
}
export type OptionSpecs = Record<string, Flag | Option>;
export type OptionValues<O extends OptionSpecs> = { [K in keyof O]?: O[K] extends Flag ? boolean : string };

export const flag = (help?: string): Flag => ({ type: "boolean", help });
export const option = (arg: string, help?: string): Option => ({ type: "string", arg, help });

export const JSON_FLAG = { json: flag("Print JSON") };
export const ROUTING_OPTIONS = {
  tier: option(`<${CAPABILITY_TIERS.join("|")}>`, "Capability tier (default: config default_tier)"),
  cli: option(`<${HARNESS_IDS.join("|")}>`, "Only use this harness"),
};

/** One parsed command line. Config and state are read when a command first asks. */
export class Invocation<O extends OptionSpecs = OptionSpecs> {
  #config?: HungryConfig;
  #store?: FsStateStore;

  constructor(
    readonly paths: HungryPaths,
    readonly values: OptionValues<O>,
    readonly positionals: string[],
    /** Arguments after `--`, which belong to the harness. */
    readonly passthrough: string[],
    readonly usage = "",
  ) {}

  get config(): HungryConfig {
    return (this.#config ??= loadConfig(this.paths));
  }

  get store(): FsStateStore {
    return (this.#store ??= new FsStateStore(this.paths));
  }

  /** A positional argument that must be there; without it, the error shows the usage. */
  readonly required = (index: number): string => {
    const value = this.positionals[index]?.trim();
    if (!value) throw new Error(`Usage: hungry-agents ${this.usage}`);
    return value;
  };

  get tier(): CapabilityTier {
    const { tier } = this.values as { tier?: string };
    return tier ? parseChoice(tier, CAPABILITY_TIERS, "--tier") : this.config.defaults.default_tier;
  }

  get cli(): HarnessId | undefined {
    const { cli } = this.values as { cli?: string };
    return cli ? parseChoice(cli, HARNESS_IDS, "--cli") : undefined;
  }
}

export interface CommandSpec<O extends OptionSpecs> {
  summary: string;
  usage: string[];
  options?: O;
  notes?: string[];
  examples: string[];
  positionals?: boolean;
  passthrough?: boolean;
  /** The command reads its whole argument list itself, from `positionals`. */
  ownParser?: boolean;
  /** Absent on a group such as `account`, which only has subcommands. */
  run?: (invocation: Invocation<O>) => unknown;
}
export type Command = CommandSpec<OptionSpecs>;

/** Checks `run` against the command's own options, then forgets their exact type. */
export function command<O extends OptionSpecs>(spec: CommandSpec<O>): Command {
  return spec as unknown as Command;
}

export function parseChoice<T extends string>(value: string, choices: readonly T[], name: string): T {
  if (!choices.includes(value as T)) {
    throw new Error(`Invalid ${name} "${value}". Expected one of: ${choices.join(", ")}`);
  }
  return value as T;
}

export function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

export function sayJson(value: unknown): void {
  say(JSON.stringify(value, null, 2));
}

/** Progress and warnings, kept off stdout so that output stays parseable. */
export function note(line: string): void {
  process.stderr.write(`[hungry-agents] ${line}\n`);
}
