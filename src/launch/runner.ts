/**
 * Harness settings that outlive a session, or are shared between sessions, must
 * not name one build: the last build to launch would take over everyone's hooks.
 * They name `run.mjs` instead, which runs the build that launched the session
 * (`HUNGRY_AGENTS_DIST`), or the installed one outside a managed session.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveHungryPaths } from "../paths.js";
import { replaceFile } from "../state/file-lock.js";

export interface Runner {
  /** The script harness settings point at. */
  file: string;
  /** The build used when a session does not say which. */
  installed: string;
}

const INSTALLED_LINE = /^const installed = (".*");$/m;

/**
 * Writes `run.mjs`. The installed build it records changes only when `install`
 * asks, or when that build no longer exists.
 */
export function ensureRunner(dataDir: string, distDir: string, options: { install?: boolean } = {}): Runner {
  const file = join(dataDir, "run.mjs");
  let installed = distDir;
  if (!options.install) {
    try {
      const recorded = INSTALLED_LINE.exec(readFileSync(file, "utf8"))?.[1];
      const dir = recorded && (JSON.parse(recorded) as string);
      if (dir && existsSync(join(dir, "hook.mjs"))) installed = dir;
    } catch {
      // Not written yet.
    }
  }
  const text = `// Written by hungry-agents; \`hungry-agents install\` rewrites it.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const installed = ${JSON.stringify(installed)};
const [name, ...args] = process.argv.slice(2);
const own = process.env.HUNGRY_AGENTS_DIST;
const script = join(own && existsSync(join(own, name + ".mjs")) ? own : installed, name + ".mjs");
process.argv = [process.argv[0], script, ...args];
await import(pathToFileURL(script).href);
`;
  if (!existsSync(file) || readFileSync(file, "utf8") !== text) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, "utf8");
    replaceFile(tmp, file);
  }
  return { file, installed };
}

/**
 * The data directory for settings there is only one of per user, such as agy's.
 * It ignores HUNGRY_AGENTS_DATA_DIR, so a run with its own data directory does
 * not leave the user's settings pointing into it.
 */
export function userDataDir(env: NodeJS.ProcessEnv): string {
  const home = env["HOME"]?.trim() || homedir();
  return resolveHungryPaths({ ...env, HUNGRY_AGENTS_DATA_DIR: undefined }, process.platform, home).dataDir;
}
