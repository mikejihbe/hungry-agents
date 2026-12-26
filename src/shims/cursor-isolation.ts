import { existsSync, lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Per-account Cursor sign-in isolation.
 *
 * cursor-agent has no `--user-data-dir` flag, and `CURSOR_CONFIG_DIR` only
 * moves `cli-config.json` — OAuth credentials stay machine-wide (on macOS the
 * keychain service `cursor-access-token`, whose name is hardcoded). The one
 * supported lever is the file credential store: `AGENT_CLI_CREDENTIAL_STORE=file`
 * makes the CLI read/write `<config-dir>/auth.json` instead of the keychain,
 * where the config dir resolves from `HOME` (macOS), `XDG_CONFIG_HOME`
 * (Linux), or `APPDATA` (Windows). Redirecting that directory per account
 * gives each hungry-agents cursor account its own sign-in.
 *
 * Verified against cursor-agent 2026.12.04. The env var is undocumented; if a
 * future release drops it, probes fail closed with `auth_err` and the account
 * stops dispatching rather than silently falling back to the wrong sign-in
 * (the collector treats an explicit `auth_file` as authoritative).
 */

export interface CursorIsolationPlan {
  /**
   * Env overrides for the login flow and every dispatched session. Stored on
   * the account's `env` so the shim forwards them automatically.
   */
  env: Record<string, string>;
  /** Absolute path of the profile's auth.json; wire into `collector_options.auth_file`. */
  authFile: string;
  /** Redirected home directory (darwin only; null elsewhere). */
  homeDir: string | null;
}

/**
 * Dotfiles symlinked into the redirected macOS home so git identity and SSH
 * keys keep working for agent shell commands. Best effort: only files that
 * exist in the real home are linked, and links are never overwritten.
 */
const DARWIN_DOTFILES = [".gitconfig", ".ssh", ".zshenv", ".zprofile"];

export function planCursorIsolation(
  profileDir: string,
  platform: NodeJS.Platform = process.platform,
): CursorIsolationPlan {
  const fileStore = { AGENT_CLI_CREDENTIAL_STORE: "file" };
  if (platform === "darwin") {
    // XDG_CONFIG_HOME is pinned inside the fake home too: when the user's
    // shell exports it, cursor's cli-config.json would otherwise follow the
    // real one and leak the active team across accounts.
    const homeDir = join(profileDir, "home");
    return {
      env: { ...fileStore, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, ".config") },
      authFile: join(homeDir, ".cursor", "auth.json"),
      homeDir,
    };
  }
  // Elsewhere the real HOME (git, ssh, shells) stays untouched.
  const windows = platform === "win32";
  return {
    env: {
      ...fileStore,
      [windows ? "APPDATA" : "XDG_CONFIG_HOME"]: profileDir,
      CURSOR_DATA_DIR: join(profileDir, "data"),
    },
    authFile: join(profileDir, windows ? "Cursor" : "cursor", "auth.json"),
    homeDir: null,
  };
}

/** Best effort: a missing dotfile only makes the agent's shell less handy. */
function linkIfAbsent(source: string, target: string): void {
  try {
    if (!existsSync(source) || lstatSync(target, { throwIfNoEntry: false })) return;
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target);
  } catch {
    // leave it missing
  }
}

/**
 * Prepares the redirected home/config dir so tools the agent runs still find
 * the user's git identity, SSH keys, and shell environment. Idempotent; safe
 * to call on every login. Never throws.
 */
export function ensureCursorIsolatedHome(
  plan: CursorIsolationPlan,
  realHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "darwin" && plan.homeDir) {
    for (const name of DARWIN_DOTFILES) linkIfAbsent(join(realHome, name), join(plan.homeDir, name));
  } else if (platform !== "win32" && plan.env.XDG_CONFIG_HOME) {
    // git reads $XDG_CONFIG_HOME/git/config.
    const realConfig = process.env.XDG_CONFIG_HOME?.trim() || join(realHome, ".config");
    linkIfAbsent(join(realConfig, "git"), join(plan.env.XDG_CONFIG_HOME, "git"));
  }
}
