import { HarnessId } from "../types.js";

/** Args that open a CLI's interactive TUI, optionally seeded with a first prompt. */
export function buildInteractiveArgs(cli: HarnessId, prompt: string): string[] {
  if (!prompt) return [];
  switch (cli) {
    case "claude":
    case "grok":
    case "cursor":
      return [prompt];
    case "agy":
      return ["-i", prompt];
    case "opencode":
      return ["--prompt", prompt];
  }
}

export function buildHeadlessOrPromptArgs(
  cli: HarnessId,
  prompt: string,
  extraArgs: string[],
): string[] {
  if (extraArgs.length > 0) {
    return prompt ? [...extraArgs, prompt] : extraArgs;
  }
  switch (cli) {
    case "claude":
      return ["-p", prompt];
    case "grok":
      return ["-p", prompt];
    case "agy":
      return ["-p", prompt];
    case "cursor":
      return ["-p", prompt];
    case "opencode":
      return ["run", prompt];
  }
}