/** Where each harness keeps an account's sign-in and settings. */
import { join } from "node:path";
import type { AccountSpec } from "../types.js";

/** Names the credentials a session took from its account, so that what it starts leaves them behind. */
export const SIGN_IN_VARS = "HUNGRY_AGENTS_SIGN_IN_VARS";

export const signInVars = (account: AccountSpec): string =>
  Object.keys(account.env)
    .filter((name) => /(_API_KEY|_TOKEN|_AUTH_PATH)$/.test(name))
    .join(",");

/** The environment to start another account from: ours, without this session's account's credentials. */
export function unsignedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const theirs = new Set([SIGN_IN_VARS, ...(env[SIGN_IN_VARS]?.split(",") ?? [])]);
  return Object.fromEntries(Object.entries(env).filter(([name]) => !theirs.has(name)));
}

export const claudeConfigDir = (account: AccountSpec): string => account.env["CLAUDE_CONFIG_DIR"] ?? account.profile_dir;

export const opencodeConfigDir = (account: AccountSpec): string =>
  account.env["OPENCODE_CONFIG_DIR"] ?? account.profile_dir;

export const codexHome = (account: AccountSpec): string =>
  account.env["CODEX_HOME"] ?? join(account.profile_dir, "codex");

export const codexEnv = (account: AccountSpec): NodeJS.ProcessEnv => ({
  ...unsignedEnv(),
  ...account.env,
  CODEX_HOME: codexHome(account),
});

/** GROK_HOME isolates sign-in and sessions while HOME keeps ~/.gitconfig and ~/.ssh. */
export function grokEnv(account: AccountSpec) {
  const GROK_HOME = account.env["GROK_HOME"] ?? join(account.profile_dir, "grok");
  return { GROK_HOME, GROK_AUTH_PATH: account.env["GROK_AUTH_PATH"] ?? join(GROK_HOME, "auth.json") };
}
