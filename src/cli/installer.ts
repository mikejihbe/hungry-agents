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
import { writeStarterConfigIfMissing } from "../config/schema.js";
import { StateStore } from "../db/store.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import {
  ensureHarnessPluginArtifacts,
  resolveDistBundlePaths,
} from "../shims/profile-setup.js";
import { HARNESS_IDS, HarnessId } from "../types.js";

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
  previous_orca_accounts: Record<string, string>;
}

export interface InstallOptions {
  clis?: HarnessId[];
  modifyPath?: boolean;
  configureOrca?: boolean;
  installDaemon?: boolean;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export function upsertFencedBlock(
  existingContent: string,
  blockLines: string[],
): string {
  const fenced = `${FENCE_START}\n${blockLines.join("\n")}\n${FENCE_END}`;
  const regex = new RegExp(
    `${escapeRegExp(FENCE_START)}[\\s\\S]*?${escapeRegExp(FENCE_END)}\\n?`,
    "g",
  );
  if (regex.test(existingContent)) {
    return existingContent.replace(regex, fenced + "\n");
  }
  const prefix =
    existingContent.length > 0 && !existingContent.endsWith("\n")
      ? existingContent + "\n\n"
      : existingContent.length > 0
        ? existingContent + "\n"
        : "";
  return prefix + fenced + "\n";
}

export function removeFencedBlock(existingContent: string): string {
  const regex = new RegExp(
    `\\n*${escapeRegExp(FENCE_START)}[\\s\\S]*?${escapeRegExp(FENCE_END)}\\n?`,
    "g",
  );
  const cleaned = existingContent.replace(regex, "");
  if (cleaned.trim() === "") return "";
  return cleaned.endsWith("\n") ? cleaned : cleaned + "\n";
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
    if (platform === "win32") {
      const cmdPath = join(paths.shimsDir, `${cli}.cmd`);
      const ps1Path = join(paths.shimsDir, `${cli}.ps1`);
      writeFileSync(
        cmdPath,
        `@echo off\r\n"${bundles.nodeExecPath}" --no-warnings=ExperimentalWarning "${bundles.shimMjs}" --shim-cli ${cli} -- %*\r\n`,
        "utf8",
      );
      writeFileSync(
        ps1Path,
        `& "${bundles.nodeExecPath}" --no-warnings=ExperimentalWarning "${bundles.shimMjs}" --shim-cli ${cli} -- @args\r\nexit $LASTEXITCODE\r\n`,
        "utf8",
      );
      created.push(cmdPath, ps1Path);
    } else {
      const posixPath = join(paths.shimsDir, cli);
      const script = `#!/bin/sh\nexec "${bundles.nodeExecPath}" --no-warnings=ExperimentalWarning "${bundles.shimMjs}" --shim-cli ${cli} -- "$@"\n`;
      writeFileSync(posixPath, script, "utf8");
      chmodSync(posixPath, 0o755);
      created.push(posixPath);
    }
  }

  // Also expose `hungry-agents` CLI itself inside shimsDir so PATH setup makes the CLI available immediately
  if (platform === "win32") {
    const selfCmd = join(paths.shimsDir, "hungry-agents.cmd");
    writeFileSync(
      selfCmd,
      `@echo off\r\n"${bundles.nodeExecPath}" --no-warnings=ExperimentalWarning "${bundles.cliMjs}" %*\r\n`,
      "utf8",
    );
    created.push(selfCmd);
  } else {
    const selfBin = join(paths.shimsDir, "hungry-agents");
    writeFileSync(
      selfBin,
      `#!/bin/sh\nexec "${bundles.nodeExecPath}" --no-warnings=ExperimentalWarning "${bundles.cliMjs}" "$@"\n`,
      "utf8",
    );
    chmodSync(selfBin, 0o755);
    created.push(selfBin);
  }

  return created;
}

function resolveRepoSkillDir(): string | null {
  const thisFile = fileURLToPath(import.meta.url);
  const candidate = resolve(join(dirname(thisFile), "..", "skills", "quota-dispatch"));
  return existsSync(join(candidate, "SKILL.md")) ? candidate : null;
}

export function runInstall(
  paths: HungryPaths = resolveHungryPaths(),
  opts: InstallOptions = {},
): InstallManifest {
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? homedir();
  const clis = opts.clis ?? [...HARNESS_IDS];

  writeStarterConfigIfMissing(paths, false);
  const store = new StateStore(paths.dbFile);
  store.close();

  ensureHarnessPluginArtifacts(paths);
  writeShimWrappers(paths, clis, platform);

  const modifiedRcFiles: string[] = [];
  if (opts.modifyPath !== false && platform !== "win32") {
    // Include .zshenv so GUI-spawned terminals (like Orca on macOS) inherit PATH shims even in non-login shells
    const rcTargets = [join(home, ".zshenv"), join(home, ".bashrc")];
    const exportLine = `case ":$PATH:" in *":${paths.shimsDir}:"*) ;; *) export PATH="${paths.shimsDir}:$PATH" ;; esac`;
    for (const rc of rcTargets) {
      const prev = existsSync(rc) ? readFileSync(rc, "utf8") : "";
      const next = upsertFencedBlock(prev, [exportLine]);
      writeFileSync(rc, next, "utf8");
      modifiedRcFiles.push(rc);
    }

    const fishConfDir = join(home, ".config", "fish", "conf.d");
    if (existsSync(join(home, ".config", "fish"))) {
      mkdirSync(fishConfDir, { recursive: true });
      const fishFile = join(fishConfDir, "hungry-agents.fish");
      writeFileSync(
        fishFile,
        `${FENCE_START}\nfish_add_path --prepend "${paths.shimsDir}"\n${FENCE_END}\n`,
        "utf8",
      );
      modifiedRcFiles.push(fishFile);
    }
  }

  // Symlink portable quota-dispatch skill into ~/.agents/skills/quota-dispatch
  let skillSymlink: string | null = null;
  const repoSkillDir = resolveRepoSkillDir();
  if (repoSkillDir) {
    const globalSkillsDir = join(home, ".agents", "skills");
    mkdirSync(globalSkillsDir, { recursive: true });
    const linkTarget = join(globalSkillsDir, "quota-dispatch");
    try {
      const st = lstatSync(linkTarget);
      if (st.isSymbolicLink()) {
        unlinkSync(linkTarget);
      }
    } catch {
      // does not exist yet
    }
    if (!existsSync(linkTarget)) {
      symlinkSync(repoSkillDir, linkTarget, "dir");
      skillSymlink = linkTarget;
    }
  }

  // Optional Orca integration: switch shimmed providers that support `system` mode so shims govern account selection
  const previousOrcaAccounts: Record<string, string> = {};
  if (opts.configureOrca !== false) {
    const orcaBin = process.env.ORCA_CLI_COMMAND || "orca";
    for (const agentId of ["claude", "opencode"] as const) {
      if (!clis.includes(agentId)) continue;
      try {
        const listOut = execFileSync(
          orcaBin,
          ["account", "list", "--agent", agentId, "--json"],
          { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] },
        );
        const parsed = JSON.parse(listOut) as {
          result?: { selectedAccountId?: string };
        };
        if (parsed?.result?.selectedAccountId) {
          previousOrcaAccounts[agentId] = parsed.result.selectedAccountId;
        }
        execFileSync(
          orcaBin,
          ["account", "select", "--agent", agentId, "--account", "system", "--json"],
          { timeout: 4000, stdio: ["ignore", "pipe", "ignore"] },
        );
      } catch {
        // Orca not installed or not running; safe to skip
      }
    }
  }

  // Optional background poller service
  let launchdPlist: string | null = null;
  let systemdUnitDir: string | null = null;
  const bundles = resolveDistBundlePaths();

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
    <string>--no-warnings=ExperimentalWarning</string>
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
        // ignore if not loaded yet
      }
      try {
        const uid = process.getuid ? process.getuid() : 501;
        execFileSync("launchctl", ["bootstrap", `gui/${uid}`, launchdPlist], {
          stdio: "ignore",
        });
      } catch {
        // ignore in headless test environments
      }
    } else if (platform === "linux") {
      systemdUnitDir = join(home, ".config", "systemd", "user");
      mkdirSync(systemdUnitDir, { recursive: true });
      writeFileSync(
        join(systemdUnitDir, "hungry-agents-poller.service"),
        `[Unit]\nDescription=hungry-agents quota poller\n\n[Service]\nExecStart="${bundles.nodeExecPath}" --no-warnings=ExperimentalWarning "${bundles.cliMjs}" daemon\nRestart=always\nRestartSec=15\n\n[Install]\nWantedBy=default.target\n`,
        "utf8",
      );
      try {
        execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
        execFileSync(
          "systemctl",
          ["--user", "enable", "--now", "hungry-agents-poller.service"],
          { stdio: "ignore" },
        );
      } catch {
        // ignore if systemd user session unavailable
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
    previous_orca_accounts: previousOrcaAccounts,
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

  // 1. Stop & remove background daemon if installed
  const plistPath =
    manifest?.launchd_plist ??
    join(home, "Library", "LaunchAgents", "dev.hungry-agents.poller.plist");
  if (existsSync(plistPath)) {
    try {
      const uid = process.getuid ? process.getuid() : 501;
      execFileSync("launchctl", ["bootout", `gui/${uid}`, plistPath], {
        stdio: "ignore",
      });
    } catch {
      // ignore
    }
    rmSync(plistPath, { force: true });
    removed.push(plistPath);
  }

  const systemdService = join(
    manifest?.systemd_unit_dir ?? join(home, ".config", "systemd", "user"),
    "hungry-agents-poller.service",
  );
  if (existsSync(systemdService)) {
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
    removed.push(systemdService);
  }

  // 2. Clean fenced PATH blocks from shell RC files
  const rcCandidates = new Set<string>([
    ...(manifest?.modified_rc_files ?? []),
    join(home, ".zshenv"),
    join(home, ".bashrc"),
    join(home, ".config", "fish", "conf.d", "hungry-agents.fish"),
  ]);
  for (const rc of rcCandidates) {
    if (!existsSync(rc)) continue;
    const prev = readFileSync(rc, "utf8");
    const next = removeFencedBlock(prev);
    if (next !== prev) {
      if (rc.endsWith("hungry-agents.fish") && next.trim() === "") {
        rmSync(rc, { force: true });
      } else {
        writeFileSync(rc, next, "utf8");
      }
      removed.push(`PATH block in ${rc}`);
    }
  }

  // 3. Remove shims & generated harness plugin bundles
  if (existsSync(paths.shimsDir)) {
    rmSync(paths.shimsDir, { recursive: true, force: true });
    removed.push(paths.shimsDir);
  }
  if (existsSync(paths.pluginsDir)) {
    rmSync(paths.pluginsDir, { recursive: true, force: true });
    removed.push(paths.pluginsDir);
  }

  // 4. Remove skill symlink if pointing to hungry-agents
  const skillLink =
    manifest?.skill_symlink ?? join(home, ".agents", "skills", "quota-dispatch");
  try {
    if (lstatSync(skillLink).isSymbolicLink()) {
      unlinkSync(skillLink);
      removed.push(skillLink);
    }
  } catch {
    // ignore
  }

  // 5. Restore previous Orca account selections
  if (manifest?.previous_orca_accounts) {
    const orcaBin = process.env.ORCA_CLI_COMMAND || "orca";
    for (const [agentId, prevAccount] of Object.entries(
      manifest.previous_orca_accounts,
    )) {
      try {
        execFileSync(
          orcaBin,
          [
            "account",
            "select",
            "--agent",
            agentId,
            "--account",
            prevAccount,
            "--json",
          ],
          { timeout: 4000, stdio: ["ignore", "pipe", "ignore"] },
        );
      } catch {
        // ignore
      }
    }
  }

  if (existsSync(paths.installManifestFile)) {
    rmSync(paths.installManifestFile, { force: true });
    removed.push(paths.installManifestFile);
  }

  // 6. Preserve or purge state & profiles
  if (opts.purgeState && existsSync(paths.stateDir)) {
    rmSync(paths.stateDir, { recursive: true, force: true });
    removed.push(paths.stateDir);
  } else if (existsSync(paths.dbFile)) {
    preserved.push(paths.dbFile);
  }

  if (opts.purgeProfiles && existsSync(paths.profilesDir)) {
    rmSync(paths.profilesDir, { recursive: true, force: true });
    removed.push(paths.profilesDir);
  } else if (existsSync(paths.profilesDir)) {
    preserved.push(paths.profilesDir);
  }

  if (existsSync(paths.configFile)) {
    preserved.push(paths.configFile);
  }

  return { removed, preserved };
}
