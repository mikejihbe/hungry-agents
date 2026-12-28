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
  quotasDir: string;
  leasesDir: string;
  handoffsDir: string;
  orchestrationDir: string;
  overageDir: string;
  pricingCacheFile: string;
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

/**
 * Converts an account ID like `claude:work` into a cross-OS filesystem-safe
 * slug (`claude__work`) so Windows NTFS never chokes on `:` in paths.
 */
export function toSafeFileSlug(id: string): string {
  return id.replace(/:/g, "__").replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function resolveHungryPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): HungryPaths {
  const fromEnv = (name: string): string | undefined => {
    const value = env[name];
    return value ? expandTilde(value, home) : undefined;
  };
  const windows = platform === "win32";
  const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
  const base = {
    config: windows ? env.APPDATA || join(home, "AppData", "Roaming") : join(home, ".config"),
    data: windows ? localAppData : join(home, ".local", "share"),
    state: windows ? join(localAppData, "State") : join(home, ".local", "state"),
  };
  const directory = (kind: "CONFIG" | "DATA" | "STATE", fallback: string): string =>
    resolve(
      fromEnv(`HUNGRY_AGENTS_${kind}_DIR`) ?? join(fromEnv(`XDG_${kind}_HOME`) ?? fallback, "hungry-agents"),
    );
  const configDir = directory("CONFIG", base.config);
  const dataDir = directory("DATA", base.data);
  const stateDir = directory("STATE", base.state);
  const configFile = resolve(fromEnv("HUNGRY_AGENTS_CONFIG_FILE") ?? join(configDir, "config.toml"));

  return {
    configDir,
    configFile,
    dataDir,
    shimsDir: join(dataDir, "shims"),
    profilesDir: join(dataDir, "profiles"),
    pluginsDir: join(dataDir, "plugins"),
    stateDir,
    quotasDir: join(stateDir, "quotas"),
    leasesDir: join(stateDir, "leases"),
    handoffsDir: join(stateDir, "handoffs"),
    orchestrationDir: join(stateDir, "orchestration"),
    overageDir: join(stateDir, "overage"),
    pricingCacheFile: join(stateDir, "pricing-cache.json"),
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
