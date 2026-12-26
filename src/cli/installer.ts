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
  resolveDistBundlePaths,
} from "../shims/harness-artifacts.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  HarnessId,
} from "../types.js";

const FENCE_START = "# >>> hungry-agents initialize >>>";
const FENCE_END = "# <<< hungry-agents initialize <<<";

export interface InstallManifest {
  installed_at: string;
  platform: NodeJS.Platform;
  shims_dir: string;
  shimmed_clis: string[];
  modified_rc_files: string[];
  skill_symlink: string | null;
  launchd_plist: string | null;
  systemd_unit_dir: string | null;
}

export interface InstallOptions {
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

function writeShimWrappers(
  paths: HungryPaths,
  clis: HarnessId[],
  platform: NodeJS.Platform,
): string[] {
  const bundles = resolveDistBundlePaths();
  mkdirSync(paths.shimsDir, { recursive: true });
  const created: string[] = [];

  for (const cli of clis) {
    const binaryName = HARNESS_BINARY_NAMES[cli];
    if (platform === "win32") {
      const cmdPath = join(paths.shimsDir, `${binaryName}.cmd`);
      const ps1Path = join(paths.shimsDir, `${binaryName}.ps1`);
      writeFileSync(
        cmdPath,
        `@echo off\r\n"${bundles.nodeExecPath}" "${bundles.shimMjs}" --shim-cli ${cli} -- %*\r\n`,
        "utf8",
      );
      writeFileSync(
        ps1Path,
        `& "${bundles.nodeExecPath}" "${bundles.shimMjs}" --shim-cli ${cli} -- @args\r\nexit $LASTEXITCODE\r\n`,
        "utf8",
      );
      created.push(cmdPath, ps1Path);
    } else {
      const posixPath = join(paths.shimsDir, binaryName);
      const script = `#!/bin/sh\nexec "${bundles.nodeExecPath}" "${bundles.shimMjs}" --shim-cli ${cli} -- "$@"\n`;
      writeFileSync(posixPath, script, "utf8");
      chmodSync(posixPath, 0o755);
      created.push(posixPath);
    }
  }

  if (platform === "win32") {
    const selfCmd = join(paths.shimsDir, "hungry-agents.cmd");
    writeFileSync(
      selfCmd,
      `@echo off\r\n"${bundles.nodeExecPath}" "${bundles.cliMjs}" %*\r\n`,
      "utf8",
    );
    created.push(selfCmd);
  } else {
    const selfBin = join(paths.shimsDir, "hungry-agents");
    writeFileSync(
      selfBin,
      `#!/bin/sh\nexec "${bundles.nodeExecPath}" "${bundles.cliMjs}" "$@"\n`,
      "utf8",
    );
    chmodSync(selfBin, 0o755);
    created.push(selfBin);
  }

  return created;
}

function resolveRepoSkillDir(skillName: string): string | null {
  const thisFile = fileURLToPath(import.meta.url);
  const candidate = resolve(
    join(dirname(thisFile), "..", "skills", skillName),
  );
  return existsSync(join(candidate, "SKILL.md")) ? candidate : null;
}

function removeSkillSymlinkIfLink(
  globalSkillsDir: string,
  skillName: string,
): void {
  const linkTarget = join(globalSkillsDir, skillName);
  try {
    if (lstatSync(linkTarget).isSymbolicLink()) {
      unlinkSync(linkTarget);
    }
  } catch {
    // ignore
  }
}

function linkRepoSkill(home: string, skillName: string): string | null {
  const repoSkillDir = resolveRepoSkillDir(skillName);
  if (!repoSkillDir) return null;
  const globalSkillsDir = join(home, ".agents", "skills");
  mkdirSync(globalSkillsDir, { recursive: true });
  const linkTarget = join(globalSkillsDir, skillName);
  removeSkillSymlinkIfLink(globalSkillsDir, skillName);
  if (!existsSync(linkTarget)) {
    symlinkSync(repoSkillDir, linkTarget, "dir");
    return linkTarget;
  }
  return linkTarget;
}

function installHungryAgentsSkillLink(home: string): string | null {
  const globalSkillsDir = join(home, ".agents", "skills");
  mkdirSync(globalSkillsDir, { recursive: true });
  for (const legacy of ["quota-dispatch", "orchestration"]) {
    removeSkillSymlinkIfLink(globalSkillsDir, legacy);
  }
  return linkRepoSkill(home, "hungry-agents");
}

export function runInstall(
  paths: HungryPaths = resolveHungryPaths(),
  opts: InstallOptions = {},
): InstallManifest {
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? homedir();
  const clis = opts.clis ?? [...HARNESS_IDS];

  writeEmptyConfigIfMissing(paths, false);
  new FsStateStore(paths);

  const bundles = resolveDistBundlePaths();
  ensureHarnessPluginArtifacts(paths, bundles, { install: true });
  writeShimWrappers(paths, clis, platform);

  const modifiedRcFiles: string[] = [];
  if (opts.modifyPath !== false && platform !== "win32") {
    for (const rc of shellRcFiles(home)) {
      const prev = existsSync(rc) ? readFileSync(rc, "utf8") : "";
      const next = upsertFencedBlock(prev, shimsFirstLines(paths.shimsDir));
      if (next !== prev) writeFileSync(rc, next, "utf8");
      modifiedRcFiles.push(rc);
    }

    const fishConfDir = join(home, ".config", "fish", "conf.d");
    if (existsSync(join(home, ".config", "fish"))) {
      mkdirSync(fishConfDir, { recursive: true });
      const fishFile = join(fishConfDir, "hungry-agents.fish");
      writeFileSync(
        fishFile,
        `${FENCE_START}\nfish_add_path --move --prepend "${paths.shimsDir}"\n${FENCE_END}\n`,
        "utf8",
      );
      modifiedRcFiles.push(fishFile);
    }
  }

  const skillSymlink = opts.linkSkill === false ? null : installHungryAgentsSkillLink(home);

  let launchdPlist: string | null = null;
  let systemdUnitDir: string | null = null;

  if (opts.installDaemon) {
    if (platform === "darwin") {
      const agentsDir = join(home, "Library", "LaunchAgents");
      mkdirSync(agentsDir, { recursive: true });
      launchdPlist = join(agentsDir, "dev.hungry-agents.poller.plist");
      const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.hungry-agents.poller</string>
  <key>ProgramArguments</key>
  <array>
    <string>${bundles.nodeExecPath}</string>
    <string>${bundles.cliMjs}</string>
    <string>daemon</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${paths.daemonLogFile}</string>
  <key>StandardErrorPath</key>
  <string>${paths.daemonLogFile}</string>
</dict>
</plist>
`;
      writeFileSync(launchdPlist, plistXml, "utf8");
      try {
        const uid = process.getuid ? process.getuid() : 501;
        execFileSync("launchctl", ["bootout", `gui/${uid}`, launchdPlist], {
          stdio: "ignore",
        });
      } catch {
        // ignore
      }
      try {
        const uid = process.getuid ? process.getuid() : 501;
        execFileSync("launchctl", ["bootstrap", `gui/${uid}`, launchdPlist], {
          stdio: "ignore",
        });
      } catch {
        // ignore
      }
    } else if (platform === "linux") {
      systemdUnitDir = join(home, ".config", "systemd", "user");
      mkdirSync(systemdUnitDir, { recursive: true });
      writeFileSync(
        join(systemdUnitDir, "hungry-agents-poller.service"),
        `[Unit]\nDescription=hungry-agents quota poller\n\n[Service]\nExecStart="${bundles.nodeExecPath}" "${bundles.cliMjs}" daemon\nRestart=always\nRestartSec=15\n\n[Install]\nWantedBy=default.target\n`,
        "utf8",
      );
      try {
        execFileSync("systemctl", ["--user", "daemon-reload"], {
          stdio: "ignore",
        });
        execFileSync(
          "systemctl",
          ["--user", "enable", "--now", "hungry-agents-poller.service"],
          { stdio: "ignore" },
        );
      } catch {
        // ignore
      }
    }
  }

  const manifest: InstallManifest = {
    installed_at: new Date().toISOString(),
    platform,
    shims_dir: paths.shimsDir,
    shimmed_clis: clis,
    modified_rc_files: modifiedRcFiles,
    skill_symlink: skillSymlink,
    launchd_plist: launchdPlist,
    systemd_unit_dir: systemdUnitDir,
  };

  mkdirSync(dirname(paths.installManifestFile), { recursive: true });
  writeFileSync(
    paths.installManifestFile,
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  return manifest;
}

export interface UninstallOptions {
  purgeState?: boolean;
  purgeProfiles?: boolean;
  /** Report what would be removed without touching anything. */
  dryRun?: boolean;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export function runUninstall(
  paths: HungryPaths = resolveHungryPaths(),
  opts: UninstallOptions = {},
): { removed: string[]; preserved: string[] } {
  const home = opts.homeDir ?? homedir();
  const removed: string[] = [];
  const preserved: string[] = [];
  /** Every change goes through here, so a dry run cannot make one. */
  const act = (change: () => void) => {
    if (!opts.dryRun) change();
  };

  let manifest: InstallManifest | null = null;
  if (existsSync(paths.installManifestFile)) {
    try {
      manifest = JSON.parse(
        readFileSync(paths.installManifestFile, "utf8"),
      ) as InstallManifest;
    } catch {
      manifest = null;
    }
  }

  const plistPath =
    manifest?.launchd_plist ??
    join(home, "Library", "LaunchAgents", "dev.hungry-agents.poller.plist");
  if (existsSync(plistPath)) {
    act(() => {
      try {
        const uid = process.getuid ? process.getuid() : 501;
        execFileSync("launchctl", ["bootout", `gui/${uid}`, plistPath], {
          stdio: "ignore",
        });
      } catch {
        // ignore
      }
      rmSync(plistPath, { force: true });
    });
    removed.push(plistPath);
  }

  const systemdService = join(
    manifest?.systemd_unit_dir ?? join(home, ".config", "systemd", "user"),
    "hungry-agents-poller.service",
  );
  if (existsSync(systemdService)) {
    act(() => {
      try {
        execFileSync(
          "systemctl",
          ["--user", "disable", "--now", "hungry-agents-poller.service"],
          { stdio: "ignore" },
        );
      } catch {
        // ignore
      }
      rmSync(systemdService, { force: true });
    });
    removed.push(systemdService);
  }

  const rcCandidates = new Set<string>([
    ...(manifest?.modified_rc_files ?? []),
    ...shellRcFiles(home),
    join(home, ".config", "fish", "conf.d", "hungry-agents.fish"),
  ]);
  for (const rc of rcCandidates) {
    if (!existsSync(rc)) continue;
    const prev = readFileSync(rc, "utf8");
    const next = removeFencedBlock(prev);
    if (next !== prev) {
      if (rc.endsWith("hungry-agents.fish") && next.trim() === "") {
        act(() => rmSync(rc, { force: true }));
      } else {
        act(() => writeFileSync(rc, next, "utf8"));
      }
      removed.push(`PATH block in ${rc}`);
    }
  }

  if (existsSync(paths.shimsDir)) {
    act(() => rmSync(paths.shimsDir, { recursive: true, force: true }));
    removed.push(paths.shimsDir);
  }
  if (existsSync(paths.pluginsDir)) {
    act(() => rmSync(paths.pluginsDir, { recursive: true, force: true }));
    removed.push(paths.pluginsDir);
  }

  for (const skillName of ["hungry-agents", "orchestration", "quota-dispatch"]) {
    const skillLink =
      skillName === "hungry-agents"
        ? (manifest?.skill_symlink ??
          join(home, ".agents", "skills", "hungry-agents"))
        : join(home, ".agents", "skills", skillName);
    try {
      if (lstatSync(skillLink).isSymbolicLink()) {
        act(() => unlinkSync(skillLink));
        removed.push(skillLink);
      }
    } catch {
      // ignore
    }
  }

  if (existsSync(paths.installManifestFile)) {
    act(() => rmSync(paths.installManifestFile, { force: true }));
    removed.push(paths.installManifestFile);
  }

  if (opts.purgeState && existsSync(paths.stateDir)) {
    act(() => rmSync(paths.stateDir, { recursive: true, force: true }));
    removed.push(paths.stateDir);
  } else if (existsSync(paths.stateDir)) {
    preserved.push(paths.stateDir);
  }

  if (opts.purgeProfiles && existsSync(paths.profilesDir)) {
    act(() => rmSync(paths.profilesDir, { recursive: true, force: true }));
    removed.push(paths.profilesDir);
  } else if (existsSync(paths.profilesDir)) {
    preserved.push(paths.profilesDir);
  }

  if (existsSync(paths.configFile)) {
    preserved.push(paths.configFile);
  }

  return { removed, preserved };
}
