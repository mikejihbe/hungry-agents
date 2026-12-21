import { existsSync, lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AccountSpec } from "../types.js";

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

export const CURSOR_CREDENTIAL_STORE_ENV = "AGENT_CLI_CREDENTIAL_STORE";
export const CURSOR_FILE_CREDENTIAL_STORE = "file";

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
  const env: Record<string, string> = {
    [CURSOR_CREDENTIAL_STORE_ENV]: CURSOR_FILE_CREDENTIAL_STORE,
  };
  if (platform === "darwin") {
    // File-store path is `$HOME/.cursor/auth.json`; HOME is the only lever.
    // XDG_CONFIG_HOME is pinned inside the fake home too: when the user's
    // shell exports it, cursor's cli-config.json would otherwise follow the
    // real one and leak the active team across accounts.
    const homeDir = join(profileDir, "home");
    env.HOME = homeDir;
    env.XDG_CONFIG_HOME = join(homeDir, ".config");
    return {
      env,
      authFile: join(homeDir, ".cursor", "auth.json"),
      homeDir,
    };
  }
  if (platform === "win32") {
    // File-store path is `%APPDATA%/Cursor/auth.json`.
    env.APPDATA = profileDir;
    env.CURSOR_DATA_DIR = join(profileDir, "data");
    return {
      env,
      authFile: join(profileDir, "Cursor", "auth.json"),
      homeDir: null,
    };
  }
  // Linux: file-store path is `$XDG_CONFIG_HOME/cursor/auth.json`, and the
  // CLI's own config dir follows the same variable, so everything lands under
  // profileDir while the real HOME (git, ssh, shells) stays untouched.
  env.XDG_CONFIG_HOME = profileDir;
  env.CURSOR_DATA_DIR = join(profileDir, "data");
  return {
    env,
    authFile: join(profileDir, "cursor", "auth.json"),
    homeDir: null,
  };
}

function symlinkBestEffort(source: string, target: string): void {
  try {
    if (!existsSync(source)) return;
    // Already present (file, directory, or symlink): leave it alone.
    lstatSync(target);
    return;
  } catch {
    // Target missing — create the link below.
  }
  try {
    mkdirSync(join(target, ".."), { recursive: true });
    symlinkSync(source, target);
  } catch {
    // Best effort: a missing dotfile only degrades agent shell ergonomics.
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
  try {
    if (platform === "darwin" && plan.homeDir) {
      for (const name of DARWIN_DOTFILES) {
        symlinkBestEffort(join(realHome, name), join(plan.homeDir, name));
      }
      return;
    }
    if (platform === "win32") return;
    // Linux: keep the user's XDG git config visible under the redirected
    // XDG_CONFIG_HOME (git reads $XDG_CONFIG_HOME/git/config).
    const realXdg =
      process.env.XDG_CONFIG_HOME?.trim() || join(realHome, ".config");
    const redirectedXdg = plan.env.XDG_CONFIG_HOME;
    if (redirectedXdg) {
      symlinkBestEffort(join(realXdg, "git"), join(redirectedXdg, "git"));
    }
  } catch {
    // Best effort.
  }
}

/** True when a cursor account carries isolated file-store credentials. */
export function isCursorFileStoreAccount(account: AccountSpec): boolean {
  return (
    account.cli === "cursor" &&
    account.env[CURSOR_CREDENTIAL_STORE_ENV] === CURSOR_FILE_CREDENTIAL_STORE
  );
}