import { claudeConfigDir, codexHome, grokEnv, opencodeConfigDir } from "../harness/account-home.js";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeClaudeKeychainServiceName,
  deleteKeychainEntry,
  hasKeychainEntry,
} from "../collectors/claude-credential-store.js";
import { loadConfig, writeEmptyConfigIfMissing } from "../config/schema.js";
import { OUR_AGY_HOOK_SETS, resolveAgyHooksJsonPath, resolveAgyMcpConfigPath } from "../launch/agy-hooks.js";
import {
  ensureHarnessPluginArtifacts,
  readJsonObject,
  resolveDistBundlePaths,
} from "../launch/harness-artifacts.js";
import { removeCodexHooks } from "../launch/codex.js";
import { runnerPath } from "../launch/runner.js";
import { agyManagedPath, claudeMcpConfigPath, sharedMcpPath, syncAgyMcp, syncGrokMcp, withoutGrokMcp } from "../mcp/shared.js";
import { type HungryPaths, oldShimsDir, resolveHungryPaths } from "../paths.js";
import { atomicWriteJson, FsStateStore } from "../state/fs-store.js";
import type { AccountSpec } from "../types.js";

interface InstallManifest {
  installed_at: string;
  platform: NodeJS.Platform;
  skill_symlink: string | null;
  launchd_plist: string | null;
  systemd_unit_dir: string | null;
}

interface InstallOptions {
  /** Link the skill into the home directory. Off for throwaway installs. */
  linkSkill?: boolean;
  installDaemon?: boolean | undefined;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

/** Makes one change and says what it was; a dry run only says. */
type Change = (what: string, apply: () => void) => void;

const isPresent = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function removeIfPresent(change: Change, path: string, before: () => void = () => {}): void {
  if (!isPresent(path)) return;
  change(path, () => {
    before();
    rmSync(path, { recursive: true, force: true });
  });
}

/** Startup files that releases up to 0.4 put a block in. */
const SHELL_FILES = [
  ".zshenv", ".zprofile", ".zshrc", ".zlogin",
  ".bashrc", ".bash_profile", ".bash_login", ".profile",
  join(".config", "fish", "conf.d", "hungry-agents.fish"),
];
const SHELL_BLOCK = /\n*# >>> hungry-agents initialize >>>[\s\S]*?# <<< hungry-agents initialize <<<\n?/g;

/**
 * Releases up to 0.4 put wrappers named `claude`, `grok` and so on first on
 * PATH. They run a file this version no longer has, so they must go. A block
 * for another data directory belongs to another install.
 */
function removeOldShims(change: Change, home: string, paths: HungryPaths): void {
  const shims = oldShimsDir(paths);
  for (const file of SHELL_FILES.map((name) => join(home, name))) {
    if (!existsSync(file)) continue;
    const before = readFileSync(file, "utf8");
    const after = before.replace(SHELL_BLOCK, (block: string, at: number) => {
      if (!block.includes(shims)) return block;
      // A block in the middle leaves one line break between its neighbours.
      return at > 0 ? "\n" : "";
    });
    if (after === before) continue;
    // We created the files that hold nothing else. A link is the user's own.
    const remove = after.trim() === "" && !lstatSync(file).isSymbolicLink();
    change(`PATH block in ${file}`, () => (remove ? rmSync(file) : writeFileSync(file, after, "utf8")));
  }
  removeIfPresent(change, shims);
}

/**
 * An earlier build gave agy its hooks as a plugin. agy still loads one left
 * behind, so every hook runs twice.
 */
function removeOldAgyPlugin(change: Change, home: string, paths: HungryPaths): void {
  const link = join(home, ".gemini", "config", "plugins", "hungry-agents");
  const plugin = join(paths.pluginsDir, "agy-plugin");
  if (isSymlink(link) && resolve(dirname(link), readlinkSync(link)) === plugin) {
    change(`old agy plugin link ${link}`, () => unlinkSync(link));
  }
  removeIfPresent(change, plugin);
}

const SKILL = "hungry-agents";
/** What the skill used to be called; installing and uninstalling both clean these up. */
const LEGACY_SKILLS = ["orchestration", "quota-dispatch"];
const skillLinkPath = (home: string, name: string) => join(home, ".agents", "skills", name);

/** Only links are ours to remove; a real folder there is the user's own skill. */
function isSymlink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

function installSkillLink(home: string): string | null {
  const link = skillLinkPath(home, SKILL);
  mkdirSync(dirname(link), { recursive: true });
  for (const name of LEGACY_SKILLS) {
    if (isSymlink(skillLinkPath(home, name))) unlinkSync(skillLinkPath(home, name));
  }
  const source = resolve(dirname(fileURLToPath(import.meta.url)), "..", "skills", SKILL);
  if (!existsSync(join(source, "SKILL.md"))) return null;
  if (isSymlink(link)) unlinkSync(link);
  if (!existsSync(link)) symlinkSync(source, link, "dir");
  return link;
}

/** Service managers complain about jobs that are already, or not yet, loaded. */
function runQuietly(command: string, ...args: string[]): void {
  try {
    execFileSync(command, args, { stdio: "ignore" });
  } catch {
    // nothing to do about it
  }
}

const launchctl = (verb: "bootstrap" | "bootout", plist: string) =>
  runQuietly("launchctl", verb, `gui/${process.getuid?.() ?? 501}`, plist);
const systemctl = (...args: string[]) => runQuietly("systemctl", "--user", ...args);

const plistPath = (home: string) => join(home, "Library", "LaunchAgents", "dev.hungry-agents.poller.plist");
const systemdUnitDir = (home: string) => join(home, ".config", "systemd", "user");
const SYSTEMD_SERVICE = "hungry-agents-poller.service";

function installLaunchdDaemon(home: string, logFile: string): string {
  const { nodeExecPath, cliMjs } = resolveDistBundlePaths();
  const plist = plistPath(home);
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.hungry-agents.poller</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeExecPath}</string>
    <string>${cliMjs}</string>
    <string>daemon</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logFile}</string>
  <key>StandardErrorPath</key>
  <string>${logFile}</string>
</dict>
</plist>
`,
    "utf8",
  );
  launchctl("bootout", plist);
  launchctl("bootstrap", plist);
  return plist;
}

function installSystemdDaemon(home: string): string {
  const { nodeExecPath, cliMjs } = resolveDistBundlePaths();
  const dir = systemdUnitDir(home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, SYSTEMD_SERVICE),
    `[Unit]
Description=hungry-agents quota poller

[Service]
ExecStart="${nodeExecPath}" "${cliMjs}" daemon
Restart=always
RestartSec=15

[Install]
WantedBy=default.target
`,
    "utf8",
  );
  systemctl("daemon-reload");
  systemctl("enable", "--now", SYSTEMD_SERVICE);
  return dir;
}

export function runInstall(
  paths: HungryPaths = resolveHungryPaths(),
  opts: InstallOptions = {},
): InstallManifest & { removed: string[] } {
  const { platform = process.platform, homeDir: home = homedir() } = opts;
  writeEmptyConfigIfMissing(paths, false);
  new FsStateStore(paths);
  ensureHarnessPluginArtifacts(paths, { install: true });
  const removed: string[] = [];
  const change: Change = (what, apply) => (apply(), removed.push(what));
  removeOldShims(change, home, paths);
  removeOldAgyPlugin(change, home, paths);
  const manifest: InstallManifest = {
    installed_at: new Date().toISOString(),
    platform,
    skill_symlink: opts.linkSkill === false ? null : installSkillLink(home),
    launchd_plist:
      opts.installDaemon && platform === "darwin" ? installLaunchdDaemon(home, paths.daemonLogFile) : null,
    systemd_unit_dir: opts.installDaemon && platform === "linux" ? installSystemdDaemon(home) : null,
  };
  atomicWriteJson(paths.installManifestFile, manifest);
  return { ...manifest, removed };
}

/** Takes keys out of a JSON file we share with the user; deletes it if nothing else is in it. */
function editJson(change: Change, file: string, edit: (root: Record<string, unknown>) => void): void {
  const root = readJsonObject(file);
  const before = JSON.stringify(root);
  edit(root);
  if (JSON.stringify(root) === before) return;
  const rest = Object.values(root).some((value) => Object.keys(Object(value)).length > 0 || Object(value) !== value);
  change(`hungry-agents entries in ${file}`, () => (rest ? atomicWriteJson(file, root) : rmSync(file)));
}

/** What launching a session leaves in the folders its harness reads. */
function removeHarnessEntries(change: Change, paths: HungryPaths, accounts: AccountSpec[], home: string): void {
  const agyHomes = accounts.filter((a) => a.cli === "agy").map((a) => a.env["HOME"] ?? home);
  for (const HOME of new Set([home, ...agyHomes])) {
    removeOldAgyPlugin(change, HOME, paths);
    const mcpFile = resolveAgyMcpConfigPath({ HOME });
    const managedFile = agyManagedPath(paths);
    const shared = (readJsonObject(managedFile)[mcpFile] ?? []) as string[];
    if (shared.length) {
      change(`shared MCP servers in ${mcpFile} (${shared.join(", ")})`, () => syncAgyMcp({}, mcpFile, managedFile));
    }
    editJson(change, mcpFile, (root) => {
      delete (root["mcpServers"] as Record<string, unknown> | undefined)?.["hungry-agents"];
    });
    editJson(change, resolveAgyHooksJsonPath({ HOME }), (root) => {
      for (const name of OUR_AGY_HOOK_SETS) delete root[name];
    });
  }

  for (const account of accounts.filter((a) => a.cli === "claude")) {
    removeIfPresent(change, claudeMcpConfigPath(claudeConfigDir(account)));
  }
  for (const account of accounts.filter((a) => a.cli === "codex")) {
    editJson(change, join(codexHome(account), "hooks.json"), (root) => removeCodexHooks(root, paths.dataDir));
  }
  for (const account of accounts.filter((a) => a.cli === "grok")) {
    const grokHome = grokEnv(account).GROK_HOME;
    removeIfPresent(change, join(grokHome, "hooks", "hungry-agents.json"));
    const config = join(grokHome, "config.toml");
    const text = existsSync(config) ? readFileSync(config, "utf8") : "";
    if (withoutGrokMcp(text, grokHome) !== text) change(`shared MCP servers in ${config}`, () => syncGrokMcp({}, grokHome));
  }
  for (const account of accounts.filter((a) => a.cli === "opencode")) {
    const configDir = opencodeConfigDir(account);
    removeIfPresent(change, join(configDir, "plugins", "hungry-agents.js"));
  }
}

/** On macOS Claude Code keeps each profile's sign-in in the Keychain, not in its folder. */
function removeClaudeKeychainEntries(change: Change, { profilesDir }: HungryPaths): void {
  if (process.platform !== "darwin" || !existsSync(profilesDir)) return;
  for (const name of readdirSync(profilesDir).filter((dir) => dir.startsWith("claude__"))) {
    const service = computeClaudeKeychainServiceName(join(profilesDir, name));
    if (hasKeychainEntry(service)) change(`Keychain entry "${service}"`, () => deleteKeychainEntry(service));
  }
}

export function runUninstall(
  paths: HungryPaths = resolveHungryPaths(),
  opts: {
    purgeState?: boolean | undefined;
    purgeProfiles?: boolean | undefined;
    purgeConfig?: boolean | undefined;
    /** Report what would be removed without touching anything. */
    dryRun?: boolean | undefined;
    homeDir?: string;
  } = {},
): { removed: string[]; preserved: string[] } {
  const home = opts.homeDir ?? homedir();
  const manifest = readJsonObject(paths.installManifestFile) as Partial<InstallManifest>;
  const { accounts } = loadConfig(paths);
  const removed: string[] = [];
  const change: Change = (what, apply) => {
    if (!opts.dryRun) apply();
    removed.push(what);
  };
  const remove = (path: string, before?: () => void) => removeIfPresent(change, path, before);

  const plist = manifest.launchd_plist ?? plistPath(home);
  remove(plist, () => launchctl("bootout", plist));
  remove(join(manifest.systemd_unit_dir ?? systemdUnitDir(home), SYSTEMD_SERVICE), () =>
    systemctl("disable", "--now", SYSTEMD_SERVICE),
  );
  removeOldShims(change, home, paths);
  removeHarnessEntries(change, paths, accounts, home);
  for (const link of [
    manifest.skill_symlink ?? skillLinkPath(home, SKILL),
    ...LEGACY_SKILLS.map((name) => skillLinkPath(home, name)),
  ]) {
    if (isSymlink(link)) remove(link);
  }
  remove(paths.pluginsDir);
  remove(runnerPath(paths.dataDir));
  remove(paths.installManifestFile);

  if (opts.purgeState) remove(paths.stateDir);
  if (opts.purgeProfiles) {
    removeClaudeKeychainEntries(change, paths);
    remove(paths.profilesDir);
  }
  const configFiles = [paths.configFile, sharedMcpPath(paths)];
  if (opts.purgeConfig) configFiles.forEach((file) => remove(file));
  if (!opts.dryRun) {
    for (const dir of [paths.dataDir, paths.configDir]) {
      try {
        rmdirSync(dir);
      } catch {
        // Gone already, or it still holds something.
      }
    }
  }

  const kept = [
    ...(opts.purgeState ? [] : [paths.stateDir]),
    ...(opts.purgeProfiles ? [] : [paths.profilesDir]),
    ...(opts.purgeConfig ? [] : configFiles),
  ];
  return { removed, preserved: kept.filter((path) => existsSync(path)) };
}
