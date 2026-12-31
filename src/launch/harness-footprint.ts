import { existsSync, lstatSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileAtomic } from "../files.js";
import { claudeConfigDir, codexHome, grokEnv, opencodeConfigDir } from "../harness/account-home.js";
import { grokMcpFiles, syncAgyMcp, syncGrokMcp, withoutGrokMcp } from "../mcp/shared.js";
import type { HungryPaths } from "../paths.js";
import { atomicWriteJson } from "../state/fs-store.js";
import { type AccountSpec, type HarnessId, VERSION } from "../types.js";
import { HUNGRY_AGY_HOOK_SET_ID, OUR_AGY_HOOK_SETS } from "./agy-hooks.js";
import { CODEX_PROFILE, codexHookFiles, removeCodexHooks } from "./codex.js";
import { claudeFormatHooks, currentRunner, hookCommand, hungryMcpServer, readJsonObject } from "./harness-artifacts.js";
import type { Runner } from "./runner.js";

type Change = (what: string, apply: () => void) => void;
type Json = Record<string, unknown>;
type Probe = {
  id: string;
  missing?: "warn";
  present?: () => boolean | Promise<boolean>;
};

type Artifact = {
  path: string;
  remove?: (change: Change) => void;
  probe?: Probe;
  install?: (runner: Runner) => void;
};

type Artifacts = Record<string, Artifact>;
type Footprint = {
  installed?: (paths: HungryPaths) => Artifacts;
  profile?: (account: AccountSpec, paths: HungryPaths, home: string) => Artifacts;
};

function owned(path: string, probe?: Probe, install?: Artifact["install"]): Artifact {
  const remove = (change: Change) => {
    if (lstatSync(path, { throwIfNoEntry: false })) change(path, () => rmSync(path, { force: true }));
  };
  return { path, remove, ...(probe && { probe }), ...(install && { install }) };
}

function jsonEntries(path: string, edit: (root: Json) => void, probe: Probe): Artifact {
  function edited() {
    const root = readJsonObject(path);
    const before = JSON.stringify(root);
    edit(root);
    return { root, changed: before !== JSON.stringify(root) };
  }
  return {
    path,
    probe: { ...probe, present: probe.present ?? (() => edited().changed) },
    remove(change) {
      const { root, changed } = edited();
      if (!changed) return;
      const rest = Object.values(root).some((value) => Object.keys(Object(value)).length > 0 || Object(value) !== value);
      const keepFile = rest || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
      change(`hungry-agents entries in ${path}`, () => (keepFile ? atomicWriteJson(path, root) : rmSync(path, { force: true })));
    },
  };
}

function writeClaudeHooks(file: string, runner: Runner): void {
  // Stays running while the session is idle, so a child's result can start a turn.
  const mailWatch = { ...hookCommand(runner, "claude", "MailWatch", 86_400), asyncRewake: true };
  atomicWriteJson(file, {
    hooks: {
      ...claudeFormatHooks(runner, "claude"),
      Stop: [{ hooks: [hookCommand(runner, "claude", "Stop"), mailWatch] }],
      SessionStart: [{ hooks: [hookCommand(runner, "claude", "SessionStart"), mailWatch] }],
    },
  });
}

function writeOpenCodeStub(file: string, runner: Runner): void {
  writeFileAtomic(file, `import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const own = process.env.HUNGRY_AGENTS_DIST;
const name = "opencode-plugin.mjs";
const plugin = join(own && existsSync(join(own, name)) ? own : ${JSON.stringify(runner.installed)}, name);
export default (await import(pathToFileURL(plugin).href)).default;
`);
}

/** OpenCode 2 loads only `.js`/`.ts` files with a default `{ id, setup }`. */
export async function loadableOpenCodePlugin(file: string): Promise<boolean> {
  if (!/\.(js|ts)$/.test(file)) return false;
  const plugin = (await import(pathToFileURL(file).href)).default;
  return typeof plugin?.id === "string" && typeof plugin?.setup === "function";
}

function agyProfile(paths: HungryPaths, env: NodeJS.ProcessEnv) {
  const home = env["HOME"]?.trim() || homedir();
  const config = join(home, ".gemini", "config");
  const hooksFile = join(config, "hooks.json");
  const mcpFile = join(config, "mcp_config.json");
  const managed = join(paths.stateDir, "agy-shared-mcp.json");
  const mcp = jsonEntries(mcpFile, (root) => {
    delete (root["mcpServers"] as Json | undefined)?.["hungry-agents"];
  }, { id: "profile:mcp_config" });
  return {
    hooks: jsonEntries(hooksFile, (root) => {
      for (const name of OUR_AGY_HOOK_SETS) delete root[name];
    }, { id: "profile:hooks_json", present: () => Boolean(readJsonObject(hooksFile)[HUNGRY_AGY_HOOK_SET_ID]) }),
    mcp: {
      ...mcp,
      remove(change: Change) {
        const shared = readJsonObject(managed)[mcpFile] as string[] | undefined;
        if (shared?.length) {
          change(`shared MCP servers in ${mcpFile} (${shared.join(", ")})`, () => syncAgyMcp({}, mcpFile, managed));
        }
        mcp.remove?.(change);
      },
    },
    managed: { path: managed },
  };
}

/** The integration files each harness loads, with their ownership and smoke probes. */
export const HARNESS_FOOTPRINT = {
  claude: {
    installed(paths) {
      const dir = join(paths.pluginsDir, "claude-plugin");
      const manifest = join(dir, ".claude-plugin", "plugin.json");
      const hooks = join(dir, "hooks", "hooks.json");
      const mcp = join(dir, ".mcp.json");
      return {
        manifest: owned(manifest, { id: "artifacts:plugin" }, () => atomicWriteJson(manifest, {
          name: "hungry-agents",
          version: VERSION,
          description: "Quota-paced 85% drain warning, 90% rollover, and budget MCP tools",
        })),
        hooks: owned(hooks, { id: "artifacts:hooks" }, (runner) => writeClaudeHooks(hooks, runner)),
        mcp: owned(mcp, { id: "artifacts:mcp", missing: "warn" }, (runner) => {
          atomicWriteJson(mcp, { mcpServers: { "hungry-agents": hungryMcpServer(runner) } });
        }),
      };
    },
    profile(account) {
      return {
        settings: owned(join(account.profile_dir, "hungry-agents-settings.json")),
        mcp: owned(join(claudeConfigDir(account), "hungry-mcp.json")),
      };
    },
  },
  grok: {
    installed(paths) {
      const file = join(paths.pluginsDir, "grok-compat", "settings.json");
      return {
        settings: owned(file, { id: "artifacts:compat_settings" }, (runner) => {
          atomicWriteJson(file, { hooks: claudeFormatHooks(runner, "grok", 4) });
        }),
      };
    },
    profile(account) {
      const home = grokEnv(account).GROK_HOME;
      const { config, record } = grokMcpFiles(home);
      return {
        hooks: owned(join(home, "hooks", "hungry-agents.json"), { id: "profile:hooks", missing: "warn" }),
        config: {
          path: config,
          remove(change: Change) {
            const text = existsSync(config) ? readFileSync(config, "utf8") : "";
            if (withoutGrokMcp(text, home) !== text || existsSync(record)) {
              change(`shared MCP servers in ${config}`, () => syncGrokMcp({}, home));
            }
          },
        },
      };
    },
  },
  codex: {
    profile(account, paths) {
      const home = codexHome(account);
      const { hooks } = codexHookFiles(home);
      return {
        hooks: jsonEntries(hooks, (root) => removeCodexHooks(root, paths.dataDir), {
          id: "profile:hooks", missing: "warn",
        }),
        rules: owned(join(home, "rules", "hungry-agents.rules"), { id: "profile:rules", missing: "warn" }),
        layer: owned(join(home, `${CODEX_PROFILE}.config.toml`)),
      };
    },
  },
  agy: {
    profile(account, paths, home) {
      return agyProfile(paths, { HOME: account.env["HOME"]?.trim() || home });
    },
    user: agyProfile,
    oldPlugin(paths: HungryPaths, home: string) {
      const link = join(home, ".gemini", "config", "plugins", "hungry-agents");
      const dir = join(paths.pluginsDir, "agy-plugin");
      return { link, dir };
    },
  },
  opencode: {
    installed(paths) {
      const file = join(paths.pluginsDir, "opencode", "hungry-agents.js");
      return {
        stub: owned(file, { id: "artifacts:plugin_stub", present: () => loadableOpenCodePlugin(file) }, (runner) => {
          writeOpenCodeStub(file, runner);
        }),
      };
    },
    profile(account) {
      const dir = opencodeConfigDir(account);
      return {
        config: { path: join(dir, "opencode.json"), probe: { id: "profile:config", missing: "warn" as const } },
        plugin: owned(join(dir, "plugins", "hungry-agents.js"), { id: "profile:plugin", missing: "warn" }),
        // OpenCode ignores `.mjs` files in its plugins folder.
        oldPlugin: owned(join(dir, "plugins", "hungry-agents.mjs")),
      };
    },
  },
  cursor: {},
} satisfies Record<HarnessId, Footprint & Record<string, unknown>>;

const rowFor = (harness: HarnessId): Footprint => HARNESS_FOOTPRINT[harness];

function installedArtifacts(paths: HungryPaths): Artifact[] {
  return Object.values<Footprint>(HARNESS_FOOTPRINT).flatMap((row) => Object.values(row.installed?.(paths) ?? {}));
}

export function ensureHarnessPluginArtifacts(paths: HungryPaths, options: { install?: boolean } = {}): void {
  const runner = currentRunner(paths.dataDir, options);
  for (const file of installedArtifacts(paths)) file.install?.(runner);
}

function profileArtifacts(paths: HungryPaths, accounts: AccountSpec[], home: string): Artifact[] {
  const files = accounts.flatMap((account) =>
    Object.values(rowFor(account.cli).profile?.(account, paths, home) ?? {}).map((file) => [`${account.cli}:${file.path}`, file] as const),
  );
  return [...new Map(files).values()];
}

export function harnessProbes(harness: HarnessId, paths: HungryPaths, accounts: AccountSpec[], home: string): (Probe & { path: string })[] {
  const install = Object.values(rowFor(harness).installed?.(paths) ?? {});
  return [...install, ...profileArtifacts(paths, accounts, home)].flatMap(({ path, probe }) => probe ? [{ path, ...probe }] : []);
}

/** agy still loads the old plugin, so an upgrade would run every hook twice. */
export function removeOldAgyPlugin(change: Change, home: string, paths: HungryPaths): void {
  const { link, dir } = HARNESS_FOOTPRINT.agy.oldPlugin(paths, home);
  if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && resolve(dirname(link), readlinkSync(link)) === dir) {
    change(`old agy plugin link ${link}`, () => rmSync(link));
  }
  if (lstatSync(dir, { throwIfNoEntry: false })) change(dir, () => rmSync(dir, { recursive: true, force: true }));
}

export function removeHarnessEntries(change: Change, paths: HungryPaths, accounts: AccountSpec[], home: string): void {
  const agyHomes = new Set([home, ...accounts.filter((a) => a.cli === "agy").map((a) => a.env["HOME"]?.trim() || home)]);
  for (const HOME of agyHomes) removeOldAgyPlugin(change, HOME, paths);
  const custom = accounts.filter((a) => a.cli !== "agy" || (a.env["HOME"]?.trim() || home) !== home);
  const { hooks, mcp } = agyProfile(paths, { HOME: home });
  for (const file of [hooks, mcp, ...installedArtifacts(paths), ...profileArtifacts(paths, custom, home)]) file.remove?.(change);
}
