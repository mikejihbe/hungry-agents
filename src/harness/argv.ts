import type { HarnessId } from "../types.js";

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

/** Args that run one prompt and exit; the caller's own flags replace ours. */
export function buildHeadlessArgs(cli: HarnessId, prompt: string, extraArgs: string[] = []): string[] {
  if (extraArgs.length > 0) return prompt ? [...extraArgs, prompt] : extraArgs;
  return [cli === "opencode" ? "run" : "-p", prompt];
}
