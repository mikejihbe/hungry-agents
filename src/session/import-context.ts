import { existsSync, readFileSync } from "node:fs";

export const IMPORT_CONTEXT_FILE_ENV = "HUNGRY_AGENTS_IMPORT_CONTEXT_FILE";

export function setImportContextFile(env: NodeJS.ProcessEnv, file: string | null | undefined): void {
  const path = file?.trim();
  if (path) env[IMPORT_CONTEXT_FILE_ENV] = path;
  else delete env[IMPORT_CONTEXT_FILE_ENV];
}

/** Claude Code inlines at most 10,000 chars of hook context; leave room for the preamble. */
const MAX_IMPORT_INJECT_CHARS = 7_000;

/**
 * Context added on SessionStart when resume-session / dispatch sets the env var.
 * A long transcript is pointed at, with only its most recent part inlined.
 */
export function importContextHookNotice(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const path = env[IMPORT_CONTEXT_FILE_ENV]?.trim();
  if (!path || !existsSync(path)) return undefined;
  let body = readFileSync(path, "utf8").trim();
  if (!body) return undefined;
  if (body.length > MAX_IMPORT_INJECT_CHARS) {
    body =
      `Only the end of the transcript is shown here. Read the file for the rest.\n\n…` +
      body.slice(-MAX_IMPORT_INJECT_CHARS);
  }
  return `## Imported prior agent session transcript (\`${path}\`)\n\n${body}`;
}

/** The opening prompt: without one an interactive session just sits idle. */
export function buildImportSeedPrompt(seed: string, path: string): string {
  return `${seed}\n\nThe prior session's transcript is at ${path}. Read it before doing anything else, starting from the end if it is long.`;
}
