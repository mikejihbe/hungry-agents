import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import { probeAndRecordAccounts } from "../../collectors/index.js";
import {
  applyAutoDiscoveryToAccount,
  buildDefaultAccountSpec,
  buildDefaultWindowSpec,
  parseDurationHours,
  parseFlexibleFraction,
  resolveAccountLookup,
} from "../../config/mutate.js";
import { loadConfig, saveConfig, writeEmptyConfigIfMissing } from "../../config/schema.js";
import { detectOpenCodeEndpoint, OpenCodeEndpoint } from "../../config/opencode-endpoint.js";
import { normalizePathForComparison, resolveHungryPaths, toSafeFileSlug, HungryPaths } from "../../paths.js";
import { evaluateAccountWindows, selectAccount } from "../../scheduler/engine.js";
import {
  ensureGrokProfileHooks,
  ensureOpenCodeProviderConfig,
  prepareSessionLaunchConfig,
} from "../../shims/profile-setup.js";
import {
  CursorIsolationPlan,
  ensureCursorIsolatedHome,
  planCursorIsolation,
} from "../../shims/cursor-isolation.js";
import { resolveUpstreamBinary } from "../../shims/resolve-binary.js";
import { FsStateStore } from "../../state/fs-store.js";
import {
  CAPABILITY_TIERS, CapabilityTier, HARNESS_BINARY_NAMES, HARNESS_IDS, HarnessId,
  LeaseRecord, ModelTierSpec, TierRole, WindowKind, WindowPacing,
} from "../../types.js";
import { normalizeOriginUrl } from "../../project/origin.js";
import { REPO_SCOPE_FILENAME, resolveProjectScope, writeRepoScopeTags } from "../../project/resolve.js";
import { emitScopeWarning, isUntaggedProjectPolicy, parseTagList } from "../../project/scope.js";
import { loadOverageLedger } from "../../overage/ledger.js";
import { accountMaxOverageUsd } from "../../overage/account.js";
import { runDispatch } from "../dispatch.js";
import { ensureFreshProbesForRouting } from "../../scheduler/probe-refresh.js";
import { runDoctor } from "../doctor.js";
import { claudeProfileCredentialsChanged, runInteractiveLogin, snapshotClaudeProfileCredentials } from "../interactive-login.js";
import { runInstall, runUninstall } from "../installer.js";
import { parseCliFlag, parseTierFlag } from "../flags.js";
import { runSupervisorMain } from "../../orchestration/supervisor.js";
import { formatHours, isCursorAgentAuthenticated, parseBoolValue, parseMaxOverageUsd, pct } from "../help.js";

export async function tryLoginCommand(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
if (subcmd === "login") {
  const { values, positionals } = parseArgs({
    args: rawArgv.slice(1),
    options: {
      "no-overage": { type: "boolean", default: false },
      "allow-overage": { type: "boolean", default: false },
      "max-overage": { type: "string" },
      "hard-limit": { type: "string" },
      url: { type: "string" },
      "api-key": { type: "string" },
      model: { type: "string" },
      concurrency: { type: "string" },
      "register-only": { type: "boolean", default: false },
      "no-install": { type: "boolean", default: false },
      tags: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  if (!values["no-install"] && !existsSync(paths.shimsDir)) {
    const isIsolatedEnv = Boolean(
      process.env.HUNGRY_AGENTS_CONFIG_DIR ||
        process.env.HUNGRY_AGENTS_DATA_DIR ||
        process.env.HUNGRY_AGENTS_STATE_DIR,
    );
    runInstall(paths, {
      modifyPath: !isIsolatedEnv,
      // Nothing under an isolated setup should reach into the real home.
      linkSkill: !isIsolatedEnv,
    });
  }

  const firstPos = positionals[0];
  if (!firstPos) {
    throw new Error(
      `Usage: hungry-agents login <claude|grok|agy|cursor|opencode> [name] [options]`,
    );
  }

  const config = loadConfig(paths);
  let cli: HarnessId;
  let profileName: string | undefined;

  // Support both `hungry-agents login claude work` AND re-authenticating an existing `hungry-agents login claude:work`
  const existingLookup = resolveAccountLookup(config.accounts, firstPos);
  if (existingLookup && !HARNESS_IDS.includes(firstPos as HarnessId)) {
    cli = existingLookup.cli;
    profileName = existingLookup.id.split(":")[1] ?? existingLookup.id;
  } else {
    const parsedCli = parseCliFlag(firstPos);
    if (!parsedCli) {
      throw new Error(
        `Expected CLI (${HARNESS_IDS.join(", ")}) as first argument to login, got "${firstPos}"`,
      );
    }
    cli = parsedCli;
    profileName = positionals[1];
  }

  if (values["no-overage"] && values["allow-overage"]) {
    throw new Error(`Cannot pass both --no-overage and --allow-overage`);
  }
  const maxOverageUsd =
    values["max-overage"] !== undefined
      ? parseMaxOverageUsd(values["max-overage"])
      : undefined;
  if (maxOverageUsd !== undefined && values["no-overage"]) {
    throw new Error(
      `Cannot pass both --no-overage and --max-overage; --max-overage 0 means included-quota-only`,
    );
  }
  // A positive budget implies allow-overage; 0 means included-quota-only (strict).
  const impliedIncludedOnly =
    maxOverageUsd === undefined ? undefined : maxOverageUsd === 0;
  const explicitOverageFlag =
    Boolean(values["no-overage"]) ||
    Boolean(values["allow-overage"]) ||
    maxOverageUsd !== undefined;

  const hardLimit = values["hard-limit"]
    ? parseFlexibleFraction(String(values["hard-limit"]), "--hard-limit")
    : undefined;
  const maxConcurrency = values.concurrency
    ? Number(values.concurrency)
    : undefined;

  const draftAccount = buildDefaultAccountSpec({
    cli,
    name: profileName,
    includedOnly: impliedIncludedOnly ?? Boolean(values["no-overage"]),
    hardLimit,
    baseUrl: typeof values.url === "string" ? values.url : undefined,
    model: typeof values.model === "string" ? values.model : undefined,
    maxConcurrency,
    defaults: config.defaults,
    paths,
  });
  if (maxOverageUsd !== undefined) {
    draftAccount.max_overage_usd = maxOverageUsd === 0 ? null : maxOverageUsd;
  }

  const existingIdx = config.accounts.findIndex(
    (a) => a.id === draftAccount.id,
  );
  const tagsOverride =
    values.tags !== undefined ? { tags: parseTagList(String(values.tags)) } : {};
  const account =
    existingIdx >= 0
      ? {
          ...config.accounts[existingIdx]!,
          ...(values["no-overage"] ? { included_only: true } : {}),
          ...(values["allow-overage"] ? { included_only: false } : {}),
          ...(impliedIncludedOnly !== undefined
            ? { included_only: impliedIncludedOnly }
            : {}),
          ...(maxOverageUsd !== undefined
            ? {
                max_overage_usd: maxOverageUsd === 0 ? null : maxOverageUsd,
              }
            : {}),
          ...(values.url
            ? {
                collector_options: {
                  ...config.accounts[existingIdx]!.collector_options,
                  base_url: String(values.url),
                },
              }
            : {}),
          ...(maxConcurrency !== undefined
            ? { max_concurrency: maxConcurrency }
            : {}),
          ...tagsOverride,
        }
      : { ...draftAccount, ...tagsOverride };

  // opencode: without an explicit --url, consult the user's opencode
  // config for the endpoint a bare `opencode` run would use. Adoption
  // rules: the detected base URL replaces unset/placeholder endpoints;
  // the detected API key and model sync when the stored endpoint is
  // unset, a placeholder, or already matches the config's endpoint.
  // A deliberately different endpoint is never clobbered.
  const OPENCODE_PLACEHOLDER_URL = "http://127.0.0.1:11435";
  const OPENCODE_PLACEHOLDER_MODEL = "omlx/Qwen3.5-122B-A10B-4bit";
  const normalizeOpenCodeUrl = (u: string) =>
    u.replace(/\/+$/, "").replace(/\/v1$/i, "");
  let detectedOpenCode: OpenCodeEndpoint | null = null;
  if (cli === "opencode") {
    const existingBase =
      existingIdx >= 0
        ? config.accounts[existingIdx]!.collector_options.base_url
        : undefined;
    const baseIsPlaceholder =
      existingIdx < 0 ||
      !existingBase ||
      existingBase === OPENCODE_PLACEHOLDER_URL;
    if (!values.url) {
      detectedOpenCode = detectOpenCodeEndpoint();
    }
    const endpointMatchesConfig =
      detectedOpenCode && existingBase
        ? normalizeOpenCodeUrl(detectedOpenCode.baseUrl) ===
          normalizeOpenCodeUrl(existingBase)
        : false;
    const adoptDetected = baseIsPlaceholder || endpointMatchesConfig;
    const effectiveBaseUrl =
      typeof values.url === "string"
        ? values.url
        : baseIsPlaceholder
          ? detectedOpenCode?.baseUrl
          : undefined;
    const effectiveApiKey =
      typeof values["api-key"] === "string"
        ? values["api-key"]
        : adoptDetected
          ? detectedOpenCode?.apiKey
          : undefined;
    const effectiveModel =
      typeof values.model === "string"
        ? values.model
        : adoptDetected
          ? detectedOpenCode?.model
          : undefined;
    if (detectedOpenCode && adoptDetected) {
      process.stderr.write(
        `Using local opencode config: endpoint ${detectedOpenCode.baseUrl}` +
          (detectedOpenCode.model
            ? `, model ${detectedOpenCode.model}`
            : "") +
          "; pass --url/--api-key/--model to override.\n",
      );
    }
    const collectorOptions = { ...account.collector_options };
    let collectorTouched = false;
    if (effectiveBaseUrl && collectorOptions.base_url !== effectiveBaseUrl) {
      collectorOptions.base_url = effectiveBaseUrl;
      collectorTouched = true;
    }
    if (effectiveApiKey && collectorOptions.api_key !== effectiveApiKey) {
      collectorOptions.api_key = effectiveApiKey;
      collectorTouched = true;
    }
    if (collectorTouched) {
      account.collector_options = collectorOptions;
    }
    // Adopt the local config's default model when the account still carries
    // the built-in placeholder model.
    if (effectiveModel) {
      for (const tier of CAPABILITY_TIERS) {
        const spec = account.models[tier];
        if (
          spec &&
          (!spec.model || spec.model === OPENCODE_PLACEHOLDER_MODEL)
        ) {
          account.models[tier] = { ...spec, model: effectiveModel };
        }
      }
    }
  }

  const profileDir =
    account.profile_dir ??
    join(paths.profilesDir, toSafeFileSlug(account.id));
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  let cursorIsolation: CursorIsolationPlan | null = null;
  if (
    cli === "cursor" &&
    profileName !== undefined &&
    profileName !== "default"
  ) {
    cursorIsolation = planCursorIsolation(profileDir);
    if (cursorIsolation.homeDir) {
      mkdirSync(cursorIsolation.homeDir, { recursive: true, mode: 0o700 });
    }
    ensureCursorIsolatedHome(cursorIsolation);
    account.env = { ...account.env, ...cursorIsolation.env };
    account.collector_options = {
      ...account.collector_options,
      auth_file: cursorIsolation.authFile,
    };
  }

  if (cli === "grok") {
    const grokHome = join(profileDir, "grok");
    mkdirSync(grokHome, { recursive: true, mode: 0o700 });
    ensureGrokProfileHooks(grokHome, paths.dataDir);
    account.env = {
      ...account.env,
      GROK_HOME: grokHome,
      GROK_AUTH_PATH: join(grokHome, "auth.json"),
    };
  }

  if (cli === "opencode") {
    const lowModel =
      account.models.low ??
      account.models.medium ?? {
        model:
          (typeof values.model === "string" ? values.model : undefined) ??
          detectedOpenCode?.model ??
          OPENCODE_PLACEHOLDER_MODEL,
        role: "primary" as const,
        optimistic_turn_cost: 0,
      };
    ensureOpenCodeProviderConfig(profileDir, account, lowModel);
  }

  // Run interactive CLI login unless `--register-only` or local HTTP OpenCode endpoint
  if (!values["register-only"] && cli !== "opencode") {
    const realBin = resolveUpstreamBinary(
      HARNESS_BINARY_NAMES[cli],
      paths.shimsDir,
    );
    if (!realBin) {
      throw new Error(
        `Upstream binary "${HARNESS_BINARY_NAMES[cli]}" not found on PATH (pass --register-only to add config without running interactive login)`,
      );
    }

    // Antigravity shares its desktop/CLI session when already signed in; only launch `agy` login if needed.
    // Unnamed cursor accounts share the machine-wide keychain sign-in; named accounts
    // use isolated file-store credentials (cursorIsolation).
    let needsInteractiveLogin = cli !== "agy";
    if (cli === "cursor") {
      needsInteractiveLogin = !isCursorAgentAuthenticated(
        realBin,
        cursorIsolation?.env,
      );
      if (!needsInteractiveLogin) {
        process.stderr.write(
          cursorIsolation
            ? `cursor profile "${account.id}" is already authenticated; reusing its isolated sign-in.\n`
            : `cursor-agent already signed in; reusing its existing sign-in for "${account.id}".\n`,
        );
      }
    }
    if (needsInteractiveLogin) {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...account.env,
      };
      let loginArgs: string[] = [];
      if (cli === "claude") {
        env.CLAUDE_CONFIG_DIR = account.env.CLAUDE_CONFIG_DIR ?? profileDir;
        // `claude login` is not an auth subcommand in current Claude Code:
        // it boots the interactive REPL with "login" as the prompt text.
        // `claude auth login` runs the browser OAuth flow and exits.
        loginArgs = ["auth", "login"];
      } else if (cli === "cursor") {
        loginArgs = ["login"];
        if (cursorIsolation) {
          process.stderr.write(
            `If your browser is already signed in to a different Cursor account, complete this login in a private window.\n`,
          );
        }
      } else if (cli === "grok") {
        loginArgs = [
          "login",
          "--leader-socket",
          join(profileDir, "leader.sock"),
        ];
      }

      process.stderr.write(
        `Launching "${cli} ${loginArgs.join(" ")}" for isolated profile "${account.id}" (${profileDir})...\n`,
      );
      // Claude Code may hand off to an interactive session after the
      // browser login instead of exiting; poll the profile's own
      // credentials so we can close that session and finish registration.
      const credsBefore =
        cli === "claude"
          ? await snapshotClaudeProfileCredentials(profileDir)
          : null;
      const loginResult = await runInteractiveLogin({
        bin: realBin,
        args: loginArgs,
        env,
        // Run the auth flow inside the profile dir: no folder-trust prompt
        // for the user's repo, and no project config leakage.
        cwd:
          cli === "claude" || cli === "cursor" ? profileDir : undefined,
        detectSuccess:
          cli === "claude"
            ? () =>
                claudeProfileCredentialsChanged(credsBefore, profileDir)
            : undefined,
      });

      if (!loginResult.success) {
        throw new Error(
          `Interactive login exited with code ${loginResult.exitCode}; "${account.id}" was not added to config.`,
        );
      }

      if (loginResult.success && cursorIsolation) {
        if (!isCursorAgentAuthenticated(realBin, cursorIsolation.env)) {
          throw new Error(
            `cursor-agent login finished but "${account.id}" still reports unauthenticated under its isolated credential store (${cursorIsolation.authFile}); account was not added.`,
          );
        }
      }
    }
  }

  // Save account into config and immediately probe to auto-discover windows & overage flags!
  if (existingIdx >= 0) {
    config.accounts[existingIdx] = account;
  } else {
    config.accounts.push(account);
  }
  saveConfig(config, paths);

  const store = new FsStateStore(paths);
  const signedIn = !values["register-only"] && cli !== "opencode";
  if (signedIn) store.forgetAuthFailure(account.id);
  const { results, discoveryNotes } = await probeAndRecordAccounts(
    config,
    store,
    paths,
    account.id,
    // A new sign-in deserves a fresh answer, whatever the old one got.
    { persistDiscoveredConfig: false, force: signedIn },
  );
  const probeRes = results[0];
  if (probeRes && probeRes.ok) {
    const disc = applyAutoDiscoveryToAccount({
      account,
      probeResult: probeRes,
      defaults: config.defaults,
      explicitOverageFlagPassed: explicitOverageFlag,
    });
    if (disc.changed || discoveryNotes.length > 0) {
      saveConfig(config, paths);
    }
    for (const n of disc.notes) {
      if (!discoveryNotes.includes(`${account.id}: ${n}`)) {
        discoveryNotes.push(`${account.id}: ${n}`);
      }
    }
  }

  if (values.json) {
    process.stdout.write(
      JSON.stringify(
        { account, probe: probeRes ?? null, discovery_notes: discoveryNotes },
        null,
        2,
      ) + "\n",
    );
    return true;
  }

  process.stdout.write(
    `Registered "${account.id}" (cli=${account.cli}, included_only=${account.included_only}, profile=${profileDir})\n`,
  );
  if (account.max_overage_usd !== null && account.max_overage_usd !== undefined) {
    process.stdout.write(
      `  paid-overflow cap: $${account.max_overage_usd}/mo (last-resort stage only)\n`,
    );
  }
  for (const note of discoveryNotes) {
    process.stdout.write(`  auto-discovered: ${note}\n`);
  }
  if (probeRes) {
    process.stdout.write(
      `  initial probe: ${probeRes.ok ? "OK" : `${probeRes.status} (${probeRes.error_msg ?? ""})`}\n`,
    );
  }
  return true;
}

  return false;
}
