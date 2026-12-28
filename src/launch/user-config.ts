import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Pointing a harness at an account profile hides the user's own global config.
 * These bring it back without replacing anything the profile already holds.
 */

/** Directories merged entry by entry, so a profile can also keep its own. */
const SHARED_DIRS = ["rules", "skills", "agents", "commands"];

/** `skills/synced` belongs to whichever account downloaded it. */
const PER_ACCOUNT = new Set(["synced"]);

/** Files copied because this machine refused a symlink; refreshed each launch. */
const COPIES = ".hungry-agents-copies.json";

type Link = typeof symlinkSync;

interface Sharing {
  home: string;
  profileDir: string;
  copies: Set<string>;
  link: Link;
}

/**
 * The user's own config dir: the harness's variable if they set it, else its
 * default. Inside a session that variable names a profile, so the answer is
 * handed down to children in `HUNGRY_AGENTS_USER_*`.
 */
export function userConfigDir(params: {
  env: NodeJS.ProcessEnv;
  variable: "CLAUDE_CONFIG_DIR" | "GROK_HOME";
  fallback: string;
  managedRoot: string;
}): string {
  const handedDown = params.env[`HUNGRY_AGENTS_USER_${params.variable}`]?.trim();
  if (handedDown) return handedDown;
  const own = params.env[params.variable]?.trim();
  return own && !isInside(params.managedRoot, own) ? resolve(own) : params.fallback;
}

function isInside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/** An `@` import path: `~` when under home, forward slashes, spaces escaped. */
export function importLine(home: string, file: string): string {
  const path = isInside(home, file) ? `~/${relative(home, file)}` : file;
  return `@${path.replace(/\\/g, "/").replace(/ /g, "\\ ")}`;
}

export function shareClaudeUserConfig(
  home: string,
  source: string,
  profileDir: string,
  link: Link = symlinkSync,
): void {
  if (!isSeparate(source, profileDir)) return;
  importClaudeMemory(home, source, profileDir);
  share(home, source, profileDir, ["keybindings.json"], link);
}

export function shareGrokUserConfig(
  home: string,
  source: string,
  grokHome: string,
  link: Link = symlinkSync,
): void {
  if (!isSeparate(source, grokHome)) return;
  share(home, source, grokHome, ["AGENTS.md"], link);
}

function share(
  home: string,
  source: string,
  profileDir: string,
  files: string[],
  link: Link,
): void {
  const manifest = join(profileDir, COPIES);
  let copied: string[] = [];
  try {
    copied = JSON.parse(readFileSync(manifest, "utf8")) as string[];
  } catch {
    // no copies yet
  }
  const sharing: Sharing = { home, profileDir, copies: new Set(copied), link };
  for (const name of files) shareEntry(sharing, join(source, name), join(profileDir, name));
  for (const name of SHARED_DIRS) shareEntries(sharing, join(source, name), join(profileDir, name));
  dropStaleCopies(sharing, source);
  bestEffort(manifest, () => {
    if (sharing.copies.size || copied.length) {
      writeFileSync(manifest, JSON.stringify([...sharing.copies]) + "\n", "utf8");
    }
  });
}

/** Copies of files the user has since deleted go too. */
function dropStaleCopies(sharing: Sharing, source: string): void {
  for (const name of sharing.copies) {
    if (existsSync(join(source, name))) continue;
    bestEffort(join(sharing.profileDir, name), () => {
      rmSync(join(sharing.profileDir, name), { force: true });
      sharing.copies.delete(name);
    });
  }
}

function isSeparate(source: string, target: string): boolean {
  if (!existsSync(source)) return false;
  return !existsSync(target) || realpathSync(source) !== realpathSync(target);
}

/**
 * An import, not a symlink: relative `@` imports inside the user's file keep
 * resolving beside it, and the profile can carry instructions of its own.
 */
function importClaudeMemory(home: string, source: string, profileDir: string): void {
  const memory = join(source, "CLAUDE.md");
  const file = join(profileDir, "CLAUDE.md");
  if (!existsSync(memory)) return;
  bestEffort(file, () => {
    if (existsSync(file) && realpathSync(file) === realpathSync(memory)) return;
    const line = importLine(home, memory);
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (current.split(/\r?\n/).some((l) => l.trim() === line)) return;
    const gap = current && !current.endsWith("\n") ? "\n" : "";
    writeFileSync(file, `${current}${gap}${line}\n`, "utf8");
  });
}

function shareEntries(sharing: Sharing, sourceDir: string, targetDir: string): void {
  pruneDeadLinks(sourceDir, targetDir);
  if (!existsSync(sourceDir) || !isSeparate(sourceDir, targetDir)) return;
  bestEffort(targetDir, () => {
    for (const name of readdirSync(sourceDir)) {
      if (name.startsWith(".") || PER_ACCOUNT.has(name)) continue;
      shareEntry(sharing, join(sourceDir, name), join(targetDir, name));
    }
  });
}

/** Removes links we made to entries the user has since deleted. */
function pruneDeadLinks(sourceDir: string, targetDir: string): void {
  if (!existsSync(targetDir)) return;
  bestEffort(targetDir, () => {
    for (const name of readdirSync(targetDir)) {
      const link = join(targetDir, name);
      if (!lstatSync(link).isSymbolicLink() || existsSync(link)) continue;
      if (resolve(readlinkSync(link)) === join(sourceDir, name)) unlinkSync(link);
    }
  });
}

function shareEntry(sharing: Sharing, source: string, target: string): void {
  if (!existsSync(source)) return;
  const key = relative(sharing.profileDir, target);
  const present = lstatSync(target, { throwIfNoEntry: false });
  if (present && !sharing.copies.has(key)) return;
  bestEffort(target, () => {
    mkdirSync(dirname(target), { recursive: true });
    const isDir = statSync(source).isDirectory();
    if (!present) {
      try {
        sharing.link(source, target, isDir ? "junction" : "file");
        return;
      } catch (err) {
        // Windows refuses file symlinks without Developer Mode.
        if (isDir) throw err;
      }
    }
    copyFileSync(source, target);
    sharing.copies.add(key);
  });
}

/** A config that cannot be shared must not stop a session from starting. */
function bestEffort(target: string, action: () => void): void {
  try {
    action();
  } catch (err) {
    process.stderr.write(
      `[hungry-agents] could not share user config into ${target}: ${(err as Error).message}\n`,
    );
  }
}

/**
 * The `--settings` file for a claude profile: the user's own settings, which the
 * profile would otherwise hide, plus what the launch needs. Null when there is
 * nothing to add.
 */
export function writeClaudeSessionSettings(
  source: string,
  profileDir: string,
  extra: Record<string, unknown>,
): string | null {
  let user: Record<string, unknown> = {};
  const file = join(source, "settings.json");
  if (isSeparate(source, profileDir) && existsSync(file)) {
    bestEffort(file, () => {
      user = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    });
  }
  const merged = { ...user, ...extra };
  if (Object.keys(merged).length === 0) return null;
  const out = join(profileDir, "hungry-agents-settings.json");
  bestEffort(out, () => {
    // Settings can carry credentials in `env`.
    writeFileSync(out, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
  });
  return existsSync(out) ? out : null;
}
