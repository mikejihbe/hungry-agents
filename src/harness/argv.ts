import type { HarnessId } from "../types.js";

export function hasFlag(argv: string[], ...flags: string[]): boolean {
  return argv.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

/**
 * Args that open a CLI's interactive TUI, optionally seeded with a first prompt,
 * then the caller's own. The prompt comes first: a flag such as claude's
 * `--disallowedTools` takes every value after it.
 */
export function buildInteractiveArgs(cli: HarnessId, prompt: string, extraArgs: string[] = []): string[] {
  if (!prompt) return [...extraArgs];
  if (cli === "agy") return ["-i", prompt, ...extraArgs];
  return [...(cli === "opencode" ? ["--prompt"] : []), prompt, ...extraArgs];
}

/** How each harness is asked to run a prompt and exit, when not with `-p`. */
export const HEADLESS: Partial<Record<HarnessId, string>> = { opencode: "run", codex: "exec" };

/** Args that run one prompt and exit; the caller's own flags replace ours. */
export function buildHeadlessArgs(cli: HarnessId, prompt: string, extraArgs: string[] = []): string[] {
  if (extraArgs.length > 0) return prompt ? [...extraArgs, prompt] : extraArgs;
  return [HEADLESS[cli] ?? "-p", prompt];
}
