import type { HarnessId } from "../types.js";

/** Args that open a CLI's interactive TUI, optionally seeded with a first prompt. */
export function buildInteractiveArgs(cli: HarnessId, prompt: string): string[] {
  if (!prompt) return [];
  if (cli === "agy") return ["-i", prompt];
  return cli === "opencode" ? ["--prompt", prompt] : [prompt];
}

/** Args that run one prompt and exit; the caller's own flags replace ours. */
export function buildHeadlessArgs(cli: HarnessId, prompt: string, extraArgs: string[] = []): string[] {
  if (extraArgs.length > 0) return prompt ? [...extraArgs, prompt] : extraArgs;
  return [cli === "opencode" ? "run" : "-p", prompt];
}
