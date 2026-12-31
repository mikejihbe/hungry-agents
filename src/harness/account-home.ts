/** Where each harness keeps an account's sign-in and settings. */
import { join } from "node:path";
import type { AccountSpec, HarnessId } from "../types.js";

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

/** The credentials each CLI reads from its environment, where one exported in the user's shell reaches every account. */
export const SHELL_KEY_VARS: Record<HarnessId, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  agy: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  grok: ["XAI_API_KEY", "GROK_CODE_XAI_API_KEY", "GROK_OAUTH_TOKEN"],
  opencode: ["OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
  cursor: ["CURSOR_API_KEY"],
};

export const claudeConfigDir = (account: AccountSpec): string => account.env["CLAUDE_CONFIG_DIR"] ?? account.profile_dir;

export const opencodeConfigDir = (account: AccountSpec): string =>
  account.env["OPENCODE_CONFIG_DIR"] ?? account.profile_dir;

export const codexHome = (account: AccountSpec): string =>
  account.env["CODEX_HOME"] ?? join(account.profile_dir, "codex");

/** The environment to run this account's CLI in: ours unsigned, then the account's, then `extra`. */
export const accountEnv = (account: AccountSpec, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...unsignedEnv(),
  ...account.env,
  ...extra,
});

export const codexEnv = (account: AccountSpec): NodeJS.ProcessEnv =>
  accountEnv(account, { CODEX_HOME: codexHome(account) });

/** GROK_HOME isolates sign-in and sessions while HOME keeps ~/.gitconfig and ~/.ssh. */
export function grokEnv(account: AccountSpec) {
  const GROK_HOME = account.env["GROK_HOME"] ?? join(account.profile_dir, "grok");
  return { GROK_HOME, GROK_AUTH_PATH: account.env["GROK_AUTH_PATH"] ?? join(GROK_HOME, "auth.json") };
}
