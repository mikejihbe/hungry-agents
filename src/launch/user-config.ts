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
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "smol-toml";

/**
 * Pointing a harness at an account profile hides the user's own global config.
 * These bring it back without replacing anything the profile already holds.
 */

const SHARED_DIRS = ["rules", "skills", "agents", "commands"];
const INSTRUCTIONS = ["AGENTS.md", "AGENTS.override.md"];

/**
 * What a profile takes from the user's config dir as it is. Directories are
 * merged entry by entry, so a profile can also keep its own. Settings and hooks
 * that need merging are handled by each harness's launch setup.
 */
const SHARED = {
  claude: { files: ["keybindings.json"], dirs: [...SHARED_DIRS, "output-styles", "themes"] },
  grok: {
    files: [...INSTRUCTIONS, "keybindings.toml", "lsp.json", "pager.toml", "sandbox.toml"],
    dirs: [...SHARED_DIRS, "hooks", "installed-plugins", "personas", "roles", "workflows"],
  },
  codex: { files: INSTRUCTIONS, dirs: [...SHARED_DIRS, "plugins/cache", "prompts", "themes"] },
  // Only for an account that signs in under a home of its own.
  cursor: {
    files: ["hooks.json", "mcp.json", "statusline.sh"],
    dirs: [...SHARED_DIRS, "hooks", "plugins/cache", "plugins/local", "plugins/marketplaces"],
  },
  // What cursor reads from its config dir, which is not always `~/.cursor`.
  cursorConfig: { files: ["permissions.json", "sandbox.json"], dirs: [] },
};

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
  variable: "CLAUDE_CONFIG_DIR" | "GROK_HOME" | "CODEX_HOME" | "CURSOR_CONFIG_DIR";
  fallback: string;
  managedRoot: string;
}): string {
  const handedDown = params.env[`HUNGRY_AGENTS_USER_${params.variable}`]?.trim();
  if (handedDown) return handedDown;
  const own = params.env[params.variable]?.trim();
  return own && !isInside(params.managedRoot, own) ? resolve(own) : params.fallback;
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/** An `@` import path: `~` when under home, forward slashes, spaces escaped. */
export function importLine(home: string, file: string): string {
  const path = isInside(home, file) ? `~/${relative(home, file)}` : file;
  return `@${path.replace(/\\/g, "/").replace(/ /g, "\\ ")}`;
}

export function shareUserConfig(
  cli: keyof typeof SHARED,
  home: string,
  source: string,
  profileDir: string,
  link: Link = symlinkSync,
): void {
  if (!isSeparate(source, profileDir)) return;
  if (cli === "claude") importClaudeMemory(home, source, profileDir);
  const { files, dirs } = SHARED[cli];
  const manifest = join(profileDir, COPIES);
  let copied: string[] = [];
  try {
    copied = JSON.parse(readFileSync(manifest, "utf8")) as string[];
  } catch {
    // no copies yet
  }
  const sharing: Sharing = { home, profileDir, copies: new Set(copied), link };
  for (const name of files) shareEntry(sharing, join(source, name), join(profileDir, name));
  for (const name of dirs) shareEntries(sharing, join(source, name), join(profileDir, name));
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

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

/** The parser's tables have no prototype, so none would compare equal to a copy read back from JSON. */
const parseToml = (text: string): Table => structuredClone(parse(text));

/** A TOML config as an object; empty when there is none, or it does not parse. */
export function readUserToml(file: string): Table {
  let config: Table = {};
  if (existsSync(file)) {
    bestEffort(file, () => {
      config = parseToml(readFileSync(file, "utf8"));
    });
  }
  return config;
}

/**
 * Three-way merge: a key the account still has as we last copied it follows the
 * user's file, and one the account set or changed itself is kept.
 */
function follow(account: Table, copied: Table, user: Table): Table {
  const out: Table = {};
  for (const key of new Set([...Object.keys(account), ...Object.keys(user)])) {
    const [mine, was, theirs] = [account[key], copied[key], user[key]];
    let value: unknown;
    if (isTable(mine) && isTable(theirs)) value = follow(mine, isTable(was) ? was : {}, theirs);
    else value = mine === undefined || isDeepStrictEqual(mine, was) ? theirs : mine;
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * For a harness with no config layer that takes every setting: the user's file
 * is merged into the account's own, leaving out what belongs to the account.
 */
function mergeSettings(params: {
  user: Table;
  file: string;
  parse: (text: string) => Table;
  stringify: (config: Table) => string;
  perAccount: string[];
}): void {
  const { file, parse, stringify, perAccount } = params;
  const record = join(dirname(file), ".hungry-agents-user-config.json");
  const user = Object.fromEntries(Object.entries(params.user).filter(([key]) => !perAccount.includes(key)));
  bestEffort(file, () => {
    const account = existsSync(file) ? parse(readFileSync(file, "utf8")) : {};
    const copied = existsSync(record) ? (JSON.parse(readFileSync(record, "utf8")) as Table) : {};
    const merged = follow(account, copied, user);
    mkdirSync(dirname(file), { recursive: true });
    // Either file can carry credentials.
    if (!isDeepStrictEqual(merged, account)) writeFileSync(file, stringify(merged), { mode: 0o600 });
    writeFileSync(record, JSON.stringify(user), { mode: 0o600 });
  });
}

/** `consent` is each account's own answer. `keep` drops our servers before the merge. */
export function mergeGrokConfig(source: string, grokHome: string, keep: (toml: string) => string): void {
  if (!isSeparate(source, grokHome)) return;
  mergeSettings({
    user: readUserToml(join(source, "config.toml")),
    file: join(grokHome, "config.toml"),
    parse: (text) => parseToml(keep(text)),
    stringify,
    perAccount: ["consent"],
  });
}

/** `cli-config.json` also holds who is signed in, and what was fetched for them. */
export function mergeCursorConfig(source: string, configDir: string): void {
  const file = join(source, "cli-config.json");
  if (!isSeparate(source, configDir) || !existsSync(file)) return;
  bestEffort(file, () => {
    mergeSettings({
      user: JSON.parse(readFileSync(file, "utf8")) as Table,
      file: join(configDir, "cli-config.json"),
      parse: (text) => JSON.parse(text) as Table,
      stringify: (config) => JSON.stringify(config, null, 2) + "\n",
      perAccount: ["authInfo", "privacyCache", "serverConfigCache", "autoReviewAvailabilityCache"],
    });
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
