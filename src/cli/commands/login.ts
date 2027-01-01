import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { probeAndRecordAccounts } from "../../collectors/index.js";
import { grokCursorToken } from "../../collectors/cursor.js";
import {
  OPENCODE_DEFAULT_MODEL,
  normalizeAccountId,
  parseFlexibleFraction,
  resolveAccountLookup,
} from "../../config/mutate.js";
import { hasConfigChoice } from "../../config/choices.js";
import { detectOpenCodeEndpoint, stripTrailingV1 } from "../../config/opencode-endpoint.js";
import { createAccount, saveConfig, updateConfig } from "../../config/schema.js";
import { billGrokAccount } from "../../config/grok-billing.js";
import { type HungryPaths, toSafeFileSlug } from "../../paths.js";
import { claudeConfigDir, codexHome, grokEnv, accountEnv } from "../../harness/account-home.js";
import { type CursorIsolationPlan, ensureCursorIsolatedHome, planCursorIsolation } from "../../launch/cursor-isolation.js";
import { HARNESS_FOOTPRINT } from "../../launch/harness-footprint.js";
import { ensureGrokProfileHooks, ensureOpenCodeProviderConfig } from "../../launch/profile-setup.js";
import { commandFor, findBinary } from "../../harness/find-binary.js";
import {
  type AccountSpec,
  CAPABILITY_TIERS,
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  type HarnessId,
  type HungryConfig,
} from "../../types.js";
import {
  type Command,
  command,
  flag,
  type Invocation,
  JSON_FLAG,
  option,
  type OptionValues,
  parseChoice,
  say,
  sayJson,
} from "../command.js";
import { requireAccount } from "../errors.js";
import { runInstall } from "../installer.js";
import {
  claudeProfileCredentialsChanged,
  runInteractiveLogin,
  snapshotClaudeProfileCredentials,
} from "../interactive-login.js";
import { applyLimits, LIMIT_OPTIONS } from "./account.js";

const LOGIN_OPTIONS = {
  ...LIMIT_OPTIONS,
  "hard-limit": option("<pct>", "Never go past this share of a window (new accounts)"),
  "api-key": option("<key>", "Endpoint key (opencode)"),
  model: option("<id>", "Default model"),
  "register-only": flag("Save the account without signing in"),
  "no-install": flag("Do not link the skill on first use"),
  ...JSON_FLAG,
};
type LoginValues = OptionValues<typeof LOGIN_OPTIONS>;

const progress = (line: string): void => void process.stderr.write(`${line}\n`);

/** `login claude work` names a harness and profile; `login claude:work` an existing account. */
function namedAccount(accounts: AccountSpec[], typed: string, name?: string): { cli: HarnessId; name?: string | undefined } {
  if (!HARNESS_IDS.includes(typed as HarnessId)) {
    const existing = resolveAccountLookup(accounts, typed);
    if (existing) return { cli: existing.cli, name: existing.id.split(":")[1] ?? existing.id };
  }
  return { cli: parseChoice(typed, HARNESS_IDS, "CLI"), name };
}

/** The account to sign in to, with this command's flags applied but nothing saved. */
function draftAccount(
  { config, paths }: Pick<Invocation, "config" | "paths">,
  values: LoginValues,
  { cli, name }: { cli: HarnessId; name?: string | undefined },
): AccountSpec {
  const id = normalizeAccountId(cli, name);
  const account = config.accounts.find((a) => a.id === id) ?? createAccount({
    cli,
    name,
    includedOnly: values["no-overage"] || Number(values["max-overage"]?.replace("$", "")) === 0 || undefined,
    hardLimit: values["hard-limit"] ? parseFlexibleFraction(values["hard-limit"], "--hard-limit") : undefined,
    model: values.model,
    defaults: config.defaults,
    paths,
  });
  applyLimits(account, values);
  return account;
}

/**
 * Without --url, use the endpoint a bare `opencode` run would. It replaces only an
 * unset or built-in endpoint: one the user chose on purpose is never overwritten.
 */
function adoptOpenCodeEndpoint(account: AccountSpec, values: LoginValues): void {
  const options = account.collector_options;
  const detected = values.url ? null : detectOpenCodeEndpoint();
  const unset = !hasConfigChoice(options, "base_url");
  const adopt = detected && (unset || detected.baseUrl === stripTrailingV1(options.base_url!)) ? detected : null;
  if (adopt) {
    progress(
      `Using local opencode config: endpoint ${adopt.baseUrl}${adopt.model ? `, model ${adopt.model}` : ""}; ` +
        "pass --url/--api-key/--model to override.",
    );
    if (unset) options.base_url = adopt.baseUrl;
  }
  const apiKey = values["api-key"] ?? adopt?.apiKey;
  if (apiKey) options.api_key = apiKey;
  const model = values.model ?? adopt?.model;
  for (const tier of CAPABILITY_TIERS) {
    const spec = account.models[tier];
    if (model !== undefined && spec && (values.model !== undefined || !hasConfigChoice(spec, "model"))) spec.model = model;
  }
}

/** Points the account at credentials of its own, where the harness allows it. */
function isolateProfile(
  account: AccountSpec,
  profileDir: string,
  paths: HungryPaths,
  name?: string,
): CursorIsolationPlan | null {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  if (account.cli === "grok") {
    const env = grokEnv(account);
    mkdirSync(env.GROK_HOME, { recursive: true, mode: 0o700 });
    Object.assign(account.env, env);
    ensureGrokProfileHooks(HARNESS_FOOTPRINT.grok.profile(account).hooks.path, paths.dataDir);
  }
  if (account.cli === "opencode") {
    const { low, medium } = account.models;
    const model = { model: OPENCODE_DEFAULT_MODEL, role: "primary", optimistic_turn_cost: 0 } as const;
    ensureOpenCodeProviderConfig(HARNESS_FOOTPRINT.opencode.profile(account).config.path, account, low ?? medium ?? model);
  }
  // An unnamed cursor account shares the machine-wide sign-in.
  if (account.cli !== "cursor" || name === undefined || name === "default") return null;
  const isolation = planCursorIsolation(profileDir);
  if (isolation.homeDir) mkdirSync(isolation.homeDir, { recursive: true, mode: 0o700 });
  ensureCursorIsolatedHome(isolation);
  Object.assign(account.env, isolation.env);
  account.collector_options.auth_file = isolation.authFile;
  return isolation;
}

function isCursorSignedIn(binary: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const out = execFileSync(...commandFor(binary, ["status", "--format", "json"]), {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      env,
    });
    return (JSON.parse(out) as { isAuthenticated?: boolean }).isAuthenticated === true;
  } catch {
    return false;
  }
}

interface SignIn {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  /** Where to run it; the profile, which has no folder-trust prompt and no project config, by default. */
  cwd?: string | undefined;
}

/** What differs from `<cli> login` run in the profile. */
const SIGN_IN: Partial<Record<HarnessId, (account: AccountSpec) => SignIn>> = {
  // `claude login` would open a chat with "login" as its prompt.
  claude: (account) => ({ args: ["auth", "login"], env: { CLAUDE_CONFIG_DIR: claudeConfigDir(account) } }),
  codex(account) {
    // Not saved on the account: a `CODEX_HOME` there means the user fills that folder.
    const home = codexHome(account);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return { env: { CODEX_HOME: home } };
  },
  grok: (account) => ({ args: ["login", "--leader-socket", join(account.profile_dir, "leader.sock")], cwd: undefined }),
};

function signInCommand(account: AccountSpec) {
  const own = SIGN_IN[account.cli]?.(account) ?? {};
  return {
    args: own.args ?? ["login"],
    env: accountEnv(account, own.env),
    cwd: "cwd" in own ? own.cwd : account.profile_dir,
  };
}

/** Runs the harness's own browser sign-in inside the account's profile. */
async function signIn(
  account: AccountSpec,
  profileDir: string,
  isolation: CursorIsolationPlan | null,
): Promise<void> {
  const { cli, id } = account;
  const binary = findBinary(HARNESS_BINARY_NAMES[cli]);
  if (!binary) {
    throw new Error(
      `Upstream binary "${HARNESS_BINARY_NAMES[cli]}" not found on PATH ` +
        "(pass --register-only to add config without running interactive login)",
    );
  }
  // Antigravity shares its desktop and CLI session.
  if (cli === "agy") return;
  if (cli === "cursor" && isCursorSignedIn(binary, isolation?.env)) {
    progress(
      isolation
        ? `cursor profile "${id}" is already authenticated; reusing its isolated sign-in.`
        : `cursor-agent already signed in; reusing its existing sign-in for "${id}".`,
    );
    return;
  }
  if (isolation) {
    progress(
      "If your browser is already signed in to a different Cursor account, complete this login in a private window.",
    );
  }

  const { args, env, cwd } = signInCommand(account);
  const isClaude = cli === "claude";
  progress(`Launching "${cli} ${args.join(" ")}" for isolated profile "${id}" (${profileDir})...`);

  // Claude Code may stay open after the browser sign-in, so watch for its credentials.
  const before = isClaude ? await snapshotClaudeProfileCredentials(profileDir) : null;
  const result = await runInteractiveLogin({
    bin: binary,
    args,
    env,
    cwd,
    detectSuccess: isClaude ? () => claudeProfileCredentialsChanged(before, profileDir) : undefined,
  });
  if (!result.success) {
    throw new Error(`Interactive login exited with code ${result.exitCode}; "${id}" was not added to config.`);
  }
  if (isolation && !isCursorSignedIn(binary, isolation.env)) {
    throw new Error(
      `cursor-agent login finished but "${id}" still reports unauthenticated under its isolated credential store ` +
        `(${isolation.authFile}); account was not added. If your cursor-agent is Grok Build, ` +
        "run `hungry-agents login grok <name>` and sign in with Cursor.",
    );
  }
}

/** For installs where npm skipped our postinstall script. An isolated setup must not reach into the real home. */
function installOnFirstUse(paths: HungryPaths): void {
  if (existsSync(paths.installManifestFile)) return;
  const { HUNGRY_AGENTS_CONFIG_DIR, HUNGRY_AGENTS_DATA_DIR, HUNGRY_AGENTS_STATE_DIR } = process.env;
  const isolated = Boolean(HUNGRY_AGENTS_CONFIG_DIR || HUNGRY_AGENTS_DATA_DIR || HUNGRY_AGENTS_STATE_DIR);
  runInstall(paths, { linkSkill: !isolated });
}

function upsertAccount(config: HungryConfig, account: AccountSpec): void {
  const at = config.accounts.findIndex((a) => a.id === account.id);
  config.accounts.splice(at === -1 ? config.accounts.length : at, 1, account);
}

async function login(invocation: Invocation<typeof LOGIN_OPTIONS>): Promise<void> {
  const { paths, values, positionals } = invocation;
  const typed = invocation.required(0);
  if (!values["no-install"]) installOnFirstUse(paths);
  const { config, store } = invocation;
  const target = namedAccount(config.accounts, typed, positionals[1]);
  const draft = draftAccount(invocation, values, target);
  if (draft.cli === "opencode") adoptOpenCodeEndpoint(draft, values);

  const profileDir = draft.profile_dir;
  const isolation = isolateProfile(draft, profileDir, paths, target.name);
  const signedIn = !values["register-only"] && draft.cli !== "opencode";
  if (signedIn) await signIn(draft, profileDir, isolation);
  const account = billGrokAccount(draft, grokCursorToken(draft) !== null, config.defaults, paths);

  upsertAccount(config, account);
  // Signing in takes minutes, in which another login may have added its account.
  updateConfig(paths, (stored) => upsertAccount(stored, account));
  if (signedIn) store.forgetAuthFailure(account.id);
  const { results, discoveryNotes } = await probeAndRecordAccounts(config, store, paths, account.id, {
    persistDiscoveredConfig: false,
    // A new sign-in deserves a fresh answer, whatever the old one got.
    force: signedIn,
    keepOverageMode: Boolean(
      values["no-overage"] || values["allow-overage"] || values["max-overage"] !== undefined,
    ),
  });
  const probe = results[0];
  if (discoveryNotes.length > 0 || probe?.ok) updateConfig(paths, (stored) => upsertAccount(stored, account));

  if (values.json) return sayJson({ account, probe: probe ?? null, discovery_notes: discoveryNotes });
  say(
    `Registered "${account.id}" (cli=${account.cli}, included_only=${account.included_only}, profile=${profileDir})`,
  );
  if (account.max_overage_usd != null) {
    say(`  paid-overflow cap: $${account.max_overage_usd}/mo (last-resort stage only)`);
  }
  for (const found of discoveryNotes) say(`  auto-discovered: ${found}`);
  if (probe) say(`  initial probe: ${probe.ok ? "OK" : `${probe.status} (${probe.error_msg ?? ""})`}`);
}

export const LOGIN_COMMANDS: Record<string, Command> = {
  login: command({
    summary: "Sign in to an isolated profile and register it",
    usage: [
      `login <${HARNESS_IDS.join("|")}> [name] [options]`,
      "login <account>                 Sign an existing account in again",
    ],
    options: LOGIN_OPTIONS,
    examples: [
      "login claude work --no-overage --tags work",
      "login claude:work",
      "login opencode studio --url http://mac-studio.local:11435",
    ],
    positionals: true,
    run: login,
  }),

  logout: command({
    summary: "Remove an account from the config (aliases: rm, remove)",
    usage: ["logout <account> [--purge] [--dry-run]"],
    options: {
      purge: flag("Also delete the account's sign-in directory"),
      "dry-run": flag("Show what would be removed; change nothing"),
    },
    examples: ["logout claude:work --dry-run", "logout grok:personal --purge"],
    positionals: true,
    run({ paths, config, values, required }) {
      const { id, profile_dir: profile } = requireAccount(config.accounts, required(0));
      const purge = values.purge && profile && existsSync(profile);
      if (values["dry-run"]) {
        const signInFate = purge
          ? `Would delete profile directory ${profile}.`
          : values.purge
            ? "There is no profile directory to delete."
            : `Would keep the sign-in at ${profile} (pass --purge to delete it).`;
        return say(
          `Dry run: nothing was changed.\nWould remove "${id}" from config and its stored quota readings.\n${signInFate}`,
        );
      }
      config.accounts = config.accounts.filter((a) => a.id !== id);
      saveConfig(config, paths);
      rmSync(join(paths.quotasDir, `${toSafeFileSlug(id)}.json`), { force: true });
      if (purge) rmSync(profile, { recursive: true, force: true });
      say(
        purge
          ? `Removed "${id}" from config and purged profile directory ${profile}.`
          : `Removed "${id}" from config (auth profile preserved at ${profile}; pass --purge to delete).`,
      );
    },
  }),
};
