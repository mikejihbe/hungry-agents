import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface HungryPaths {
  configDir: string;
  configFile: string;
  dataDir: string;
  shimsDir: string;
  profilesDir: string;
  pluginsDir: string;
  stateDir: string;
  dbFile: string;
  installManifestFile: string;
  daemonLogFile: string;
}

export function expandTilde(inputPath: string, home: string = homedir()): string {
  if (inputPath === "~") {
    return home;
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(home, inputPath.slice(2));
  }
  return inputPath;
}

export function resolveHungryPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): HungryPaths {
  let defaultConfigBase: string;
  let defaultDataBase: string;
  let defaultStateBase: string;

  if (platform === "win32") {
    const appData = env.APPDATA || join(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    defaultConfigBase = env.XDG_CONFIG_HOME
      ? expandTilde(env.XDG_CONFIG_HOME, home)
      : appData;
    defaultDataBase = env.XDG_DATA_HOME
      ? expandTilde(env.XDG_DATA_HOME, home)
      : localAppData;
    defaultStateBase = env.XDG_STATE_HOME
      ? expandTilde(env.XDG_STATE_HOME, home)
      : join(localAppData, "State");
  } else {
    defaultConfigBase = env.XDG_CONFIG_HOME
      ? expandTilde(env.XDG_CONFIG_HOME, home)
      : join(home, ".config");
    defaultDataBase = env.XDG_DATA_HOME
      ? expandTilde(env.XDG_DATA_HOME, home)
      : join(home, ".local", "share");
    defaultStateBase = env.XDG_STATE_HOME
      ? expandTilde(env.XDG_STATE_HOME, home)
      : join(home, ".local", "state");
  }

  const configDir = resolve(
    env.HUNGRY_AGENTS_CONFIG_DIR
      ? expandTilde(env.HUNGRY_AGENTS_CONFIG_DIR, home)
      : join(defaultConfigBase, "hungry-agents"),
  );
  const dataDir = resolve(
    env.HUNGRY_AGENTS_DATA_DIR
      ? expandTilde(env.HUNGRY_AGENTS_DATA_DIR, home)
      : join(defaultDataBase, "hungry-agents"),
  );
  const stateDir = resolve(
    env.HUNGRY_AGENTS_STATE_DIR
      ? expandTilde(env.HUNGRY_AGENTS_STATE_DIR, home)
      : join(defaultStateBase, "hungry-agents"),
  );

  const configFile = env.HUNGRY_AGENTS_CONFIG_FILE
    ? resolve(expandTilde(env.HUNGRY_AGENTS_CONFIG_FILE, home))
    : join(configDir, "config.toml");

  return {
    configDir,
    configFile,
    dataDir,
    shimsDir: join(dataDir, "shims"),
    profilesDir: join(dataDir, "profiles"),
    pluginsDir: join(dataDir, "plugins"),
    stateDir,
    dbFile: join(stateDir, "state.db"),
    installManifestFile: join(stateDir, "install-manifest.json"),
    daemonLogFile: join(stateDir, "poller.log"),
  };
}

export function normalizePathForComparison(
  p: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = isAbsolute(p) ? resolve(p) : p;
  return platform === "win32" || platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}
