import type { HarnessId } from "../types.js";

/** How each harness is told a session's name. The rest only see it in the prompt. */
const NAME_ARGS: Partial<Record<HarnessId, (name: string, headless: boolean) => string[]>> = {
  claude: (name) => ["--name", name],
  // Only `opencode run` takes a title.
  opencode: (name, headless) => (headless ? ["--title", name] : []),
};

export function nameArgs(cli: HarnessId, name: string | undefined, headless: boolean): string[] {
  return name ? (NAME_ARGS[cli]?.(name, headless) ?? []) : [];
}

/** Harnesses title a session from its first prompt, so a carried name leads it. */
export function namedPrompt(name: string | undefined, prompt: string): string {
  return name ? `${name}\n\n${prompt}` : prompt;
}

/**
 * What to call a session: `shown` is the harness's own title. Claude is given the
 * carried name and can be renamed, so its title wins. Elsewhere the title was
 * made up from our handoff prompt, so the carried name does.
 */
export function preferredName(cli: string, shown: string | null | undefined, carried: string | undefined): string | null {
  return (cli === "claude" ? (shown ?? carried) : (carried ?? shown)) ?? null;
}
