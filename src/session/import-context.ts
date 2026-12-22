import { existsSync, readFileSync } from "node:fs";

const MAX_IMPORT_INJECT_CHARS = 350_000;

/** Markdown injected on SessionStart when resume-session / dispatch sets the env var. */
export function importContextHookNotice(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const path = env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE?.trim();
  if (!path || !existsSync(path)) return undefined;
  let body = readFileSync(path, "utf8").trim();
  if (!body) return undefined;
  if (body.length > MAX_IMPORT_INJECT_CHARS) {
    body =
      body.slice(0, MAX_IMPORT_INJECT_CHARS) +
      `\n\n…[import truncated at ${MAX_IMPORT_INJECT_CHARS.toLocaleString()} chars]`;
  }
  return `## Imported prior agent session transcript (\`${path}\`)\n\n${body}`;
}