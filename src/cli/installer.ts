import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeEmptyConfigIfMissing } from "../config/schema.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import {
  ensureHarnessPluginArtifacts,
  readJsonObject,
  resolveDistBundlePaths,
  writeJsonFile,
} from "../shims/harness-artifacts.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  HarnessId,
} from "../types.js";

const FENCE_START = "# >>> hungry-agents initialize >>>";
const FENCE_END = "# <<< hungry-agents initialize <<<";

interface InstallManifest {
  installed_at: string;
  platform: NodeJS.Platform;
  shims_dir: string;
  shimmed_clis: string[];
  modified_rc_files: string[];
  skill_symlink: string | null;
  launchd_plist: string | null;
  systemd_unit_dir: string | null;
}

interface InstallOptions {
  clis?: HarnessId[];
  modifyPath?: boolean;
  /** Link the skill into the home directory. Off for throwaway installs. */
  linkSkill?: boolean;
  installDaemon?: boolean;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

/** Put the block at the end, moving it there if something was added after it. */
export function upsertFencedBlock(
  existingContent: string,
  blockLines: string[],
): string {
  const rest = removeFencedBlock(existingContent);
  const fenced = `${FENCE_START}\n${blockLines.join("\n")}\n${FENCE_END}\n`;
  return rest === "" ? fenced : `${rest}\n${fenced}`;
}

export function removeFencedBlock(existingContent: string): string {
  const regex = new RegExp(
    `\\n*${escapeRegExp(FENCE_START)}[\\s\\S]*?${escapeRegExp(FENCE_END)}\\n?`,
    "g",
  );
  if (!regex.test(existingContent)) return existingContent;
  // A block in the middle leaves one line break between its neighbours.
  const cleaned = existingContent.replace(regex, (block: string, at: number) =>
    at > 0 && at + block.length < existingContent.length ? "\n" : "",
  );
  if (cleaned.trim() === "") return "";
  return cleaned.endsWith("\n") ? cleaned : cleaned + "\n";
}

/**
 * POSIX shell (sh, bash, zsh) that moves the shims to the front of PATH.
 * Adding them only when absent is not enough: a later line that prepends
 * another directory leaves them behind it.
 */
function shimsFirstLines(shimsDir: string): string[] {
  return [
    `_ha_shims="${shimsDir}"`,
    `_ha_path=":$PATH:"`,
    `while case "$_ha_path" in *":$_ha_shims:"*) true ;; *) false ;; esac; do`,
    `  _ha_path="\${_ha_path%%":$_ha_shims:"*}:\${_ha_path#*":$_ha_shims:"}"`,
    `done`,
    `_ha_path="\${_ha_path#:}"`,
    `_ha_path="\${_ha_path%:}"`,
    `export PATH="$_ha_shims\${_ha_path:+:$_ha_path}"`,
    `unset _ha_shims _ha_path`,
  ];
}

/**
 * Where the block goes. Shells read these in order and any of them may prepend
 * to PATH, so the block is needed at the end of each kind of session's last file.
 */
function shellRcFiles(home: string): string[] {
  // zsh: .zshenv for scripts, .zprofile for login shells, .zshrc for interactive.
  const always = [".zshenv", ".zprofile", ".zshrc", ".bashrc"];
  // Creating these would change which files bash and zsh read, so only extend them.
  const ifPresent = [".zlogin", ".bash_profile", ".bash_login", ".profile"];
  return [
    ...always,
    ...ifPresent.filter((name) => existsSync(join(home, name))),
  ].map((name) => join(home, name));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Puts a command in the shims folder that runs one of our bundles with fixed first arguments. */
function writeWrapper(shimsDir: string, platform: NodeJS.Platform, name: string, bundle: string, args = ""): void {
  const run = `"${resolveDistBundlePaths().nodeExecPath}" "${bundle}"${args}`;
  if (platform === "win32") {
    writeFileSync(join(shimsDir, `${name}.cmd`), `@echo off\r\n${run} %*\r\n`, "utf8");
    if (args) writeFileSync(join(shimsDir, `${name}.ps1`), `& ${run} @args\r\nexit $LASTEXITCODE\r\n`, "utf8");
    return;
  }
  const file = join(shimsDir, name);
  writeFileSync(file, `#!/bin/sh\nexec ${run} "$@"\n`, "utf8");
  chmodSync(file, 0o755);
}

function writeShimWrappers({ shimsDir }: HungryPaths, clis: HarnessId[], platform: NodeJS.Platform): void {
  const { shimMjs, cliMjs } = resolveDistBundlePaths();
  mkdirSync(shimsDir, { recursive: true });
  for (const cli of clis) {
    writeWrapper(shimsDir, platform, HARNESS_BINARY_NAMES[cli], shimMjs, ` --shim-cli ${cli} --`);
  }
  writeWrapper(shimsDir, platform, "hungry-agents", cliMjs);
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
const fishFile = (home: string) => join(home, ".config", "fish", "conf.d", "hungry-agents.fish");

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

/** Puts the shims first on PATH in every shell; returns the files that do it. */
function putShimsOnPath(home: string, shimsDir: string): string[] {
  const files = shellRcFiles(home);
  for (const rc of files) {
    const before = existsSync(rc) ? readFileSync(rc, "utf8") : "";
    const after = upsertFencedBlock(before, shimsFirstLines(shimsDir));
    if (after !== before) writeFileSync(rc, after, "utf8");
  }
  if (!existsSync(join(home, ".config", "fish"))) return files;
  const fish = fishFile(home);
  mkdirSync(dirname(fish), { recursive: true });
  writeFileSync(fish, upsertFencedBlock("", [`fish_add_path --move --prepend "${shimsDir}"`]), "utf8");
  return [...files, fish];
}

export function runInstall(paths: HungryPaths = resolveHungryPaths(), opts: InstallOptions = {}): InstallManifest {
  const { platform = process.platform, homeDir: home = homedir(), clis = [...HARNESS_IDS] } = opts;
  writeEmptyConfigIfMissing(paths, false);
  new FsStateStore(paths);
  ensureHarnessPluginArtifacts(paths, { install: true });
  writeShimWrappers(paths, clis, platform);
  const manifest: InstallManifest = {
    installed_at: new Date().toISOString(),
    platform,
    shims_dir: paths.shimsDir,
    shimmed_clis: clis,
    modified_rc_files:
      opts.modifyPath !== false && platform !== "win32" ? putShimsOnPath(home, paths.shimsDir) : [],
    skill_symlink: opts.linkSkill === false ? null : installSkillLink(home),
    launchd_plist:
      opts.installDaemon && platform === "darwin" ? installLaunchdDaemon(home, paths.daemonLogFile) : null,
    systemd_unit_dir: opts.installDaemon && platform === "linux" ? installSystemdDaemon(home) : null,
  };
  writeJsonFile(paths.installManifestFile, manifest);
  return manifest;
}

export function runUninstall(
  paths: HungryPaths = resolveHungryPaths(),
  opts: {
    purgeState?: boolean;
    purgeProfiles?: boolean;
    /** Report what would be removed without touching anything. */
    dryRun?: boolean;
    homeDir?: string;
  } = {},
): { removed: string[]; preserved: string[] } {
  const home = opts.homeDir ?? homedir();
  const manifest = readJsonObject(paths.installManifestFile) as Partial<InstallManifest>;
  const removed: string[] = [];
  /** Every change goes through here, so a dry run cannot make one. */
  const change = (what: string, apply: () => void) => {
    if (!opts.dryRun) apply();
    removed.push(what);
  };
  const removeIfPresent = (path: string, before: () => void = () => {}) => {
    if (!existsSync(path)) return;
    change(path, () => {
      before();
      rmSync(path, { recursive: true, force: true });
    });
  };

  const plist = manifest.launchd_plist ?? plistPath(home);
  removeIfPresent(plist, () => launchctl("bootout", plist));
  removeIfPresent(join(manifest.systemd_unit_dir ?? systemdUnitDir(home), SYSTEMD_SERVICE), () =>
    systemctl("disable", "--now", SYSTEMD_SERVICE),
  );

  for (const rc of new Set([...(manifest.modified_rc_files ?? []), ...shellRcFiles(home), fishFile(home)])) {
    const before = existsSync(rc) ? readFileSync(rc, "utf8") : "";
    const after = removeFencedBlock(before);
    if (after === before) continue;
    const isOurFile = rc.endsWith("hungry-agents.fish") && after.trim() === "";
    change(`PATH block in ${rc}`, () => (isOurFile ? rmSync(rc, { force: true }) : writeFileSync(rc, after, "utf8")));
  }

  removeIfPresent(paths.shimsDir);
  removeIfPresent(paths.pluginsDir);
  for (const link of [
    manifest.skill_symlink ?? skillLinkPath(home, SKILL),
    ...LEGACY_SKILLS.map((name) => skillLinkPath(home, name)),
  ]) {
    if (isSymlink(link)) change(link, () => unlinkSync(link));
  }
  removeIfPresent(paths.installManifestFile);
  if (opts.purgeState) removeIfPresent(paths.stateDir);
  if (opts.purgeProfiles) removeIfPresent(paths.profilesDir);

  const preserved = [
    ...(opts.purgeState ? [] : [paths.stateDir]),
    ...(opts.purgeProfiles ? [] : [paths.profilesDir]),
    paths.configFile,
  ].filter((path) => existsSync(path));
  return { removed, preserved };
}
