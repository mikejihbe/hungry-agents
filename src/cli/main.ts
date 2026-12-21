import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import { probeAndRecordAccounts } from "../collectors/index.js";
import {
  applyAutoDiscoveryToAccount,
  buildDefaultAccountSpec,
  buildDefaultWindowSpec,
  parseDurationHours,
  parseFlexibleFraction,
  resolveAccountLookup,
} from "../config/mutate.js";
import {
  loadConfig,
  saveConfig,
  writeEmptyConfigIfMissing,
} from "../config/schema.js";
import {
  detectOpenCodeEndpoint,
  OpenCodeEndpoint,
} from "../config/opencode-endpoint.js";
import {
  normalizePathForComparison,
  resolveHungryPaths,
  toSafeFileSlug,
} from "../paths.js";
import {
  evaluateAccountWindows,
  selectAccount,
} from "../scheduler/engine.js";
import {
  ensureOpenCodeProviderConfig,
  prepareSessionLaunchConfig,
} from "../shims/profile-setup.js";
import { resolveUpstreamBinary } from "../shims/resolve-binary.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  CAPABILITY_TIERS,
  CapabilityTier,
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  HarnessId,
  LeaseRecord,
  ModelTierSpec,
  TierRole,
  WindowKind,
  WindowPacing,
} from "../types.js";
import { normalizeOriginUrl } from "../project/origin.js";
import {
  REPO_SCOPE_FILENAME,
  resolveProjectScope,
  writeRepoScopeTags,
} from "../project/resolve.js";
import {
  emitScopeWarning,
  isUntaggedProjectPolicy,
  parseTagList,
} from "../project/scope.js";
import { maybeRefreshPricingCatalog } from "../pricing/refresh.js";
import { loadOverageLedger } from "../overage/ledger.js";
import { accountMaxOverageUsd } from "../overage/account.js";
import { runDispatch } from "./dispatch.js";
import { ensureFreshProbesForRouting } from "../scheduler/probe-refresh.js";
import { runDoctor } from "./doctor.js";
import {
  claudeProfileCredentialsChanged,
  runInteractiveLogin,
  snapshotClaudeProfileCredentials,
} from "./interactive-login.js";
import {
  runInstall,
  runUninstall,
} from "./installer.js";
import {
  runMailboxPost,
  runMailboxSend,
  runMailboxStatus,
  runMailboxTail,
  runMailboxVacuum,
} from "../orchestration/mailbox-cli.js";
import { runSpawn } from "../orchestration/spawn.js";
import { listTerminalBackends } from "../orchestration/terminal-backends/registry.js";
import { MessageKind, MESSAGE_KINDS, ResultOutcome } from "../orchestration/types.js";

const HELP_TEXT = `hungry-agents v0.4.0 — Quota-paced multi-account agent scheduler & CLI shim

Usage:
  hungry-agents <command> [options]

Account Onboarding & Lifecycle (Zero Manual Config Editing):
  login <cli> [name] [--no-overage | --allow-overage | --max-overage <usd>]
                     [--tags work,personal] [--hard-limit <pct>]
                     [--url <http-url>] [--api-key <key>] [--model <id>] [--concurrency <n>] [--register-only]
        Sign in to an isolated profile (<cli> = claude|grok|agy|cursor|opencode), auto-discover
        its quota windows & extra_usage status, and save it to config.toml.
        (opencode auto-detects your local opencode.json endpoint; cursor shares
        the machine-wide cursor-agent credentials rather than an isolated profile.)
  logout <account> [--purge]             Remove an account from config (and delete auth dir with --purge)
  install [--no-modify-path] [--daemon] [--clis a,b]
                                         Install PATH shims, hooks, skill, and optional poller
  uninstall [--purge-state] [--purge-profiles]
                                         Cleanly remove shims, RC PATH block, and hooks

CLI Policy & Window Configuration:
  config [show] [--json]                 Print effective defaults, accounts, and XDG paths
  config set <key> <value>               Set global policy (warn-at, fuse-at, abort-at, grace-calls,
                                         default-tier, probe-interval, max-staleness, cache-ttl,
                                         cache-bonus, auto-discover-windows, allow-no-verify,
                                         untagged-project-policy, tagged-projects-require-tagged-accounts)
  account set <account> [--enable|--disable] [--no-overage|--allow-overage] [--tags work,personal]
                        [--max-overage <usd>] [--hard-limit <pct>] [--target <pct>] [--burst <pct>]
                        [--concurrency <n>] [--url <http-url>]
  project tags show [--json]             Show scheduling tags for cwd git repo (origin + sources)
  project tags set <tags>                Write committed .hungry-agents.toml in repo root
  project origin list [--json]           List global [[projects]] origin tag rules
  project origin set <origin> --tags <t> Upsert global project tags by normalized git origin
  project origin rm <origin>             Remove a global project origin rule
  account window <account> <win-id> [--duration <5h|7d|...>] [--pacing none|corridor]
                                    [--target <pct>] [--hard-limit <pct>] [--burst <pct>]
                                    [--kind rolling|calendar] [--anchor <iso>] [--rm]
  account model <account> --tier <max|high|medium|low> [--model <id>] [--effort <lvl>]
                          [--role primary|overflow] [--turn-cost <pct>] [--windows a,b] [--rm]

Telemetry, Scheduling & Debugging:
  status | list [--json]                 Show live utilization, pace corridors, and active leases
  probe [<account>] [--debug] [--json]   Poll live quotas (auto-discovers new windows)
  set-quota <account> <win-id> <pct> [--resets-in <5h|7d|...>]
                                         Manually record a quota reading (0..100%)
  explain [--tier <t>] [--cli <c>] [--json]
                                         Explain EDF scores, cache bonus, and disqualifications
  pick [--tier <t>] [--cli <c>] [--json] Output top healthy account as JSON
  dispatch [--tier <t>] [--cli <c>] [--prompt <text>] [--spec-file <path>] [--resume-lease <id>]
                                         (no prompt: open an interactive session on the best account)
                                         Dispatch work with automatic cross-account rollover
  spawn [--tier <t>] [--cli <c>] [--prompt <text>] [--spec-file <path>] [--parent-lease <id>]
        [--terminal-backend hooks_only|…] [--detach] [--json]
                                        Quota-routed child session under parent lease (orchestration)
  handoffs [--all] [--json]              List unclaimed per-lease rollover handoffs
  resume [<lease-id>] [--tier <t>] [--cli <c>]
                                         Resume an unclaimed per-lease handoff
  mailbox send --to <lease> --body <text> [--kind nudge|context|...] [--json]
  mailbox post --body <text> [--kind status|result] [--outcome succeeded|failed|abandoned] [--json]
  mailbox status [--root <lease-id>] [--all] [--json]  Child health (or global view with --all)
  mailbox tail --child <lease-id> [--lines N]   Fallback ring log when a backend provides one
  mailbox backends [--json]                   List terminal backends (add-ons optional)
  mailbox vacuum [--root <lease-id>] [--older-than-days 90] [--no-compact]
  which <cli> [--tier <t>] [--json]      Show [shim] -> [account + env + args] -> [real binary]
  doctor [--json]                        Verify Node, config, JSON state dirs, PATH shims, and CLIs
  daemon [--once]                        Run periodic background probe loop
`;

function formatHours(hours: number): string {
  if (!Number.isFinite(hours) || hours < 0) return "?";
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function pct(val: number): string {
  return `${(val * 100).toFixed(1)}%`;
}

function parseTierFlag(val: unknown, fallback: CapabilityTier): CapabilityTier {
  if (typeof val !== "string" || val === "") return fallback;
  if (!CAPABILITY_TIERS.includes(val as CapabilityTier)) {
    throw new Error(
      `Invalid --tier "${val}". Expected one of: ${CAPABILITY_TIERS.join(", ")}`,
    );
  }
  return val as CapabilityTier;
}

function parseCliFlag(val: unknown): HarnessId | undefined {
  if (typeof val !== "string" || val === "") return undefined;
  if (!HARNESS_IDS.includes(val as HarnessId)) {
    throw new Error(
      `Invalid CLI "${val}". Expected one of: ${HARNESS_IDS.join(", ")}`,
    );
  }
  return val as HarnessId;
}

function parseBoolValue(val: string, key: string): boolean {
  const lower = val.trim().toLowerCase();
  if (["true", "1", "on", "yes"].includes(lower)) return true;
  if (["false", "0", "off", "no"].includes(lower)) return false;
  throw new Error(`Invalid boolean "${val}" for ${key} (use on/off or true/false)`);
}

function isCursorAgentAuthenticated(realBin: string): boolean {
  try {
    const out = execFileSync(realBin, ["status", "--format", "json"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(out) as { isAuthenticated?: boolean };
    return parsed.isAuthenticated === true;
  } catch {
    return false;
  }
}

function parseMaxOverageUsd(val: unknown): number {
  const usd = Number(String(val).trim().replace(/^\$/, ""));
  if (!Number.isFinite(usd) || usd < 0) {
    throw new Error(`--max-overage must be a non-negative dollar amount`);
  }
  return usd;
}

async function runCli(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const subcmd = rawArgv[0];

  if (!subcmd || subcmd === "-h" || subcmd === "--help" || subcmd === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const paths = resolveHungryPaths();

  await maybeRefreshPricingCatalog(paths);

  if (subcmd === "init") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: { force: { type: "boolean", default: false } },
    });
    const res = writeEmptyConfigIfMissing(paths, Boolean(values.force));
    new FsStateStore(paths);
    process.stdout.write(
      res.created
        ? `Initialized config at ${res.path} (add accounts with: hungry-agents login <cli> [name])\n`
        : `Config already exists at ${res.path}\n`,
    );
    return;
  }

  if (subcmd === "install") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        "no-modify-path": { type: "boolean", default: false },
        daemon: { type: "boolean", default: false },
        clis: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const clis =
      typeof values.clis === "string"
        ? (values.clis.split(",").map((s) => s.trim()) as HarnessId[])
        : undefined;
    if (clis) {
      for (const c of clis) {
        if (!HARNESS_IDS.includes(c)) {
          throw new Error(`Invalid CLI "${c}" in --clis`);
        }
      }
    }
    const manifest = runInstall(paths, {
      clis,
      modifyPath: !values["no-modify-path"],
      installDaemon: Boolean(values.daemon),
    });
    if (values.json) {
      process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
      return;
    }
    process.stdout.write(
      `Installed hungry-agents:\n` +
        `  Config:      ${paths.configFile}\n` +
        `  State dir:   ${paths.stateDir}\n` +
        `  Shims dir:   ${manifest.shims_dir} (${manifest.shimmed_clis.join(", ")})\n` +
        `  Shell RCs:   ${manifest.modified_rc_files.join(", ") || "(skipped)"}\n` +
        `  Skill link:  ${manifest.skill_symlink ?? "(already present or skipped)"}\n` +
        `\nRegister accounts directly from the CLI:\n` +
        `  hungry-agents login claude work --no-overage\n` +
        `  hungry-agents login claude personal\n` +
        `  hungry-agents login grok work --no-overage\n` +
        `  hungry-agents login grok personal\n` +
        `  hungry-agents login agy\n` +
        `  hungry-agents login opencode studio --url http://mac-studio.local:11435\n` +
        `  hungry-agents login cursor work\n`,
    );
    return;
  }

  if (subcmd === "uninstall") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        "purge-state": { type: "boolean", default: false },
        "purge-profiles": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    const res = runUninstall(paths, {
      purgeState: Boolean(values["purge-state"]),
      purgeProfiles: Boolean(values["purge-profiles"]),
    });
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return;
    }
    process.stdout.write(`Uninstalled hungry-agents.\n`);
    if (res.removed.length > 0) {
      process.stdout.write(
        `Removed:\n${res.removed.map((r) => `  - ${r}`).join("\n")}\n`,
      );
    }
    if (res.preserved.length > 0) {
      process.stdout.write(
        `Preserved (use --purge-state / --purge-profiles to delete):\n${res.preserved.map((p) => `  - ${p}`).join("\n")}\n`,
      );
    }
    return;
  }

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
      // cursor-agent keeps its sign-in globally (OS keychain) rather than per profile, so reuse an
      // existing sign-in and only launch `cursor-agent login` when signed out.
      let needsInteractiveLogin = cli !== "agy";
      if (cli === "cursor") {
        needsInteractiveLogin = !isCursorAgentAuthenticated(realBin);
        if (!needsInteractiveLogin) {
          process.stderr.write(
            `cursor-agent already signed in; reusing its existing sign-in for "${account.id}".\n`,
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
          env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR ?? profileDir;
          // `claude login` is not an auth subcommand in current Claude Code:
          // it boots the interactive REPL with "login" as the prompt text.
          // `claude auth login` runs the browser OAuth flow and exits.
          loginArgs = ["auth", "login"];
        } else if (cli === "cursor") {
          // cursor-agent stores credentials machine-wide (Keychain); login
          // runs the browser flow and exits.
          loginArgs = ["login"];
        } else if (cli === "grok") {
          env.GROK_AUTH_PATH =
            env.GROK_AUTH_PATH ?? join(profileDir, "auth.json");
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
    const { results, discoveryNotes } = await probeAndRecordAccounts(
      config,
      store,
      paths,
      account.id,
      { persistDiscoveredConfig: false },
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
      return;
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
    return;
  }

  if (subcmd === "logout" || subcmd === "rm" || subcmd === "remove") {
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        purge: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const query = positionals[0];
    if (!query) {
      throw new Error(`Usage: hungry-agents logout <account-id> [--purge]`);
    }
    const config = loadConfig(paths);
    const target = resolveAccountLookup(config.accounts, query);
    if (!target) {
      throw new Error(`Account "${query}" not found`);
    }
    config.accounts = config.accounts.filter((a) => a.id !== target.id);
    saveConfig(config, paths);

    const quotaJson = join(paths.quotasDir, `${toSafeFileSlug(target.id)}.json`);
    rmSync(quotaJson, { force: true });

    if (values.purge && target.profile_dir && existsSync(target.profile_dir)) {
      rmSync(target.profile_dir, { recursive: true, force: true });
      process.stdout.write(
        `Removed "${target.id}" from config and purged profile directory ${target.profile_dir}.\n`,
      );
    } else {
      process.stdout.write(
        `Removed "${target.id}" from config (auth profile preserved at ${target.profile_dir}; pass --purge to delete).\n`,
      );
    }
    return;
  }

  if (subcmd === "config") {
    const action = rawArgv[1];
    if (!action || action === "show" || action === "dump" || action.startsWith("-")) {
      const config = loadConfig(paths);
      process.stdout.write(JSON.stringify({ paths, config }, null, 2) + "\n");
      return;
    }

    if (action === "set") {
      const key = rawArgv[2];
      const val = rawArgv[3];
      if (!key || val === undefined) {
        throw new Error(`Usage: hungry-agents config set <key> <value>`);
      }
      const config = loadConfig(paths);
      const d = config.defaults;

      switch (key) {
        case "warn-at":
        case "warn_watermark":
          d.warn_watermark = parseFlexibleFraction(val, key);
          break;
        case "fuse-at":
        case "fuse_watermark":
          d.fuse_watermark = parseFlexibleFraction(val, key);
          break;
        case "abort-at":
        case "hard_abort_watermark":
          d.hard_abort_watermark = parseFlexibleFraction(val, key);
          break;
        case "grace-calls":
        case "wrap_up_grace_calls":
          d.wrap_up_grace_calls = Number(val);
          break;
        case "default-tier":
        case "default_tier":
          d.default_tier = parseTierFlag(val, d.default_tier);
          break;
        case "probe-interval":
        case "probe_interval_sec":
          d.probe_interval_sec = Number(val);
          break;
        case "max-staleness":
        case "max_probe_staleness_sec":
          d.max_probe_staleness_sec = Number(val);
          break;
        case "cache-ttl":
        case "cache_ttl_sec":
          d.cache_ttl_sec = Number(val);
          break;
        case "cache-bonus":
        case "max_cache_stickiness_bonus":
          d.max_cache_stickiness_bonus = Number(val);
          break;
        case "auto-discover-windows":
        case "auto_discover_windows":
          d.auto_discover_windows = parseBoolValue(val, key);
          break;
        case "allow-no-verify":
        case "allow_git_commit_no_verify":
          d.allow_git_commit_no_verify = parseBoolValue(val, key);
          break;
        case "untagged-project-policy":
        case "untagged_project_policy":
          if (!isUntaggedProjectPolicy(val)) {
            throw new Error(
              `${key} must be untagged_accounts_only, allow_all, or deny`,
            );
          }
          d.untagged_project_policy = val;
          break;
        case "tagged-projects-require-tagged-accounts":
        case "tagged_projects_require_tagged_accounts":
          d.tagged_projects_require_tagged_accounts = parseBoolValue(val, key);
          break;
        default:
          throw new Error(
            `Unknown config key "${key}". Supported: warn-at, fuse-at, abort-at, grace-calls, default-tier, probe-interval, max-staleness, cache-ttl, cache-bonus, auto-discover-windows, allow-no-verify, untagged-project-policy, tagged-projects-require-tagged-accounts`,
          );
      }

      saveConfig(config, paths);
      process.stdout.write(`Updated defaults.${key} -> ${val}\n`);
      return;
    }

    throw new Error(`Unknown config subcommand "${action}" (expected show or set)`);
  }

  if (subcmd === "account") {
    const action = rawArgv[1];
    const config = loadConfig(paths);

    if (action === "set") {
      const { values, positionals } = parseArgs({
        args: rawArgv.slice(2),
        options: {
          enable: { type: "boolean", default: false },
          disable: { type: "boolean", default: false },
          "no-overage": { type: "boolean", default: false },
          "allow-overage": { type: "boolean", default: false },
          "max-overage": { type: "string" },
          "hard-limit": { type: "string" },
          target: { type: "string" },
          burst: { type: "string" },
          concurrency: { type: "string" },
          url: { type: "string" },
          tags: { type: "string" },
        },
        allowPositionals: true,
      });
      const acctQuery = positionals[0];
      if (!acctQuery) {
        throw new Error(
          `Usage: hungry-agents account set <account> [--tags work,personal] [options]`,
        );
      }
      const acct = resolveAccountLookup(config.accounts, acctQuery);
      if (!acct) throw new Error(`Account "${acctQuery}" not found`);

      if (values.enable) acct.enabled = true;
      if (values.disable) acct.enabled = false;
      if (values["no-overage"]) acct.included_only = true;
      if (values["allow-overage"]) acct.included_only = false;
      if (values["max-overage"] !== undefined) {
        if (values["no-overage"]) {
          throw new Error(
            `Cannot pass both --no-overage and --max-overage; --max-overage 0 means included-quota-only`,
          );
        }
        const usd = parseMaxOverageUsd(values["max-overage"]);
        acct.max_overage_usd = usd === 0 ? null : usd;
        acct.included_only = usd === 0;
      }
      if (values.concurrency !== undefined) {
        acct.max_concurrency = Number(values.concurrency);
      }
      if (typeof values.url === "string") {
        acct.collector_options.base_url = values.url;
      }
      if (values["hard-limit"] !== undefined) {
        const hl = parseFlexibleFraction(
          String(values["hard-limit"]),
          "--hard-limit",
        );
        for (const w of acct.windows) {
          w.hard_limit = hl;
          if (w.target > hl) w.target = hl;
        }
      }
      if (values.target !== undefined) {
        const tgt = parseFlexibleFraction(String(values.target), "--target");
        for (const w of acct.windows) {
          w.target = tgt;
        }
      }
      if (values.burst !== undefined) {
        const b = parseFlexibleFraction(String(values.burst), "--burst");
        for (const w of acct.windows) {
          if (w.pacing === "corridor") w.burst_allowance = b;
        }
      }
      if (values.tags !== undefined) {
        acct.tags = parseTagList(String(values.tags));
      }

      saveConfig(config, paths);
      process.stdout.write(`Updated account "${acct.id}".\n`);
      return;
    }

    if (action === "window") {
      const { values, positionals } = parseArgs({
        args: rawArgv.slice(2),
        options: {
          duration: { type: "string" },
          pacing: { type: "string" },
          target: { type: "string" },
          "hard-limit": { type: "string" },
          burst: { type: "string" },
          kind: { type: "string" },
          anchor: { type: "string" },
          rm: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });
      const [acctQuery, winId] = positionals;
      if (!acctQuery || !winId) {
        throw new Error(
          `Usage: hungry-agents account window <account> <window-id> [--duration 5h|7d] [--pacing none|corridor] [--target 90%] [--hard-limit 90%] [--burst 15%] [--rm]`,
        );
      }
      const acct = resolveAccountLookup(config.accounts, acctQuery);
      if (!acct) throw new Error(`Account "${acctQuery}" not found`);

      if (values.rm) {
        acct.windows = acct.windows.filter((w) => w.id !== winId);
        saveConfig(config, paths);
        process.stdout.write(`Removed window "${winId}" from "${acct.id}".\n`);
        return;
      }

      let win = acct.windows.find((w) => w.id === winId);
      if (!win) {
        const dur = values.duration
          ? parseDurationHours(String(values.duration), "--duration")
          : winId.includes("5h")
            ? 5
            : 168;
        win = buildDefaultWindowSpec(winId, dur, config.defaults.fuse_watermark);
        acct.windows.push(win);
      }

      if (values.duration !== undefined) {
        win.duration_hours = parseDurationHours(
          String(values.duration),
          "--duration",
        );
      }
      if (values.kind !== undefined) {
        win.kind = String(values.kind) as WindowKind;
      }
      if (values.anchor !== undefined) {
        win.anchor_iso = String(values.anchor);
      }
      if (values.pacing !== undefined) {
        win.pacing = String(values.pacing) as WindowPacing;
      }
      if (values["hard-limit"] !== undefined) {
        win.hard_limit = parseFlexibleFraction(
          String(values["hard-limit"]),
          "--hard-limit",
        );
      }
      if (values.target !== undefined) {
        win.target = parseFlexibleFraction(String(values.target), "--target");
      }
      if (values.burst !== undefined) {
        win.burst_allowance = parseFlexibleFraction(
          String(values.burst),
          "--burst",
        );
      }

      saveConfig(config, paths);
      process.stdout.write(
        `Configured window "${win.id}" on "${acct.id}" (duration=${win.duration_hours}h, pacing=${win.pacing}, target=${pct(win.target)}, hard_limit=${pct(win.hard_limit)}).\n`,
      );
      return;
    }

    if (action === "model") {
      const { values, positionals } = parseArgs({
        args: rawArgv.slice(2),
        options: {
          tier: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          role: { type: "string" },
          "turn-cost": { type: "string" },
          windows: { type: "string" },
          rm: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });
      const acctQuery = positionals[0];
      if (!acctQuery || !values.tier) {
        throw new Error(
          `Usage: hungry-agents account model <account> --tier <max|high|medium|low> [--model <id>] [--effort <lvl>] [--role primary|overflow] [--rm]`,
        );
      }
      const acct = resolveAccountLookup(config.accounts, acctQuery);
      if (!acct) throw new Error(`Account "${acctQuery}" not found`);
      const tier = parseTierFlag(values.tier, config.defaults.default_tier);

      if (values.rm) {
        delete acct.models[tier];
        saveConfig(config, paths);
        process.stdout.write(`Removed tier "${tier}" from "${acct.id}".\n`);
        return;
      }

      const existing: ModelTierSpec = acct.models[tier] ?? {
        role: "primary",
        optimistic_turn_cost: 0.002,
      };
      if (values.model !== undefined) existing.model = String(values.model);
      if (values.effort !== undefined) {
        existing.effort = String(values.effort) as ModelTierSpec["effort"];
      }
      if (values.role !== undefined) {
        existing.role = String(values.role) as TierRole;
      }
      if (values["turn-cost"] !== undefined) {
        existing.optimistic_turn_cost = parseFlexibleFraction(
          String(values["turn-cost"]),
          "--turn-cost",
        );
      }
      if (values.windows !== undefined) {
        existing.windows = String(values.windows)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }

      acct.models[tier] = existing;
      saveConfig(config, paths);
      process.stdout.write(
        `Configured tier "${tier}" on "${acct.id}" (model=${existing.model ?? "(cli-default)"}, effort=${existing.effort ?? "(default)"}, role=${existing.role}).\n`,
      );
      return;
    }

    throw new Error(
      `Unknown account subcommand "${action ?? ""}" (expected: set, window, model)`,
    );
  }

  if (subcmd === "probe") {
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        debug: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const config = loadConfig(paths);
    let filterId: string | undefined;
    if (positionals[0]) {
      const matched = resolveAccountLookup(config.accounts, positionals[0]);
      if (!matched) {
        throw new Error(`Account "${positionals[0]}" not found`);
      }
      filterId = matched.id;
    }

    const store = new FsStateStore(paths);
    const { results, discoveryNotes } = await probeAndRecordAccounts(
      config,
      store,
      paths,
      filterId,
    );

    if (values.json) {
      const out = values.debug
        ? { results, discovery_notes: discoveryNotes }
        : {
            results: results.map(({ debug_payload: _dbg, ...rest }) => rest),
            discovery_notes: discoveryNotes,
          };
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      return;
    }

    if (results.length === 0) {
      process.stdout.write(
        `No accounts registered yet. Run "hungry-agents login <cli> [name]" first.\n`,
      );
      return;
    }

    for (const note of discoveryNotes) {
      process.stdout.write(`[AUTO-DISCOVERED] ${note}\n`);
    }
    for (const r of results) {
      const badge = r.ok ? "OK" : r.status.toUpperCase();
      process.stdout.write(
        `[${badge}] ${r.account_id} (${r.latency_ms}ms)${r.error_msg ? ` — ${r.error_msg}` : ""}\n`,
      );
      for (const w of r.readings) {
        if (w.window_id === "__health__") continue;
        const resetStr = w.resets_at_ms
          ? `resets ${new Date(w.resets_at_ms).toISOString()}`
          : "unstarted / rolling";
        process.stdout.write(
          `    window ${w.window_id.padEnd(14)} used=${pct(w.utilization).padStart(6)}  (${resetStr})\n`,
        );
      }
      if (values.debug && r.debug_payload !== undefined) {
        process.stdout.write(
          `    debug: ${JSON.stringify(r.debug_payload)}\n`,
        );
      }
    }
    return;
  }

  if (subcmd === "set-quota") {
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        "resets-in": { type: "string" },
        "resets-in-hours": { type: "string" },
      },
      allowPositionals: true,
    });
    const [acctQuery, windowId, usedVal] = positionals;
    if (!acctQuery || !windowId || usedVal === undefined) {
      throw new Error(
        `Usage: hungry-agents set-quota <account> <window-id> <used-pct> [--resets-in 5h|7d]`,
      );
    }
    const config = loadConfig(paths);
    const account = resolveAccountLookup(config.accounts, acctQuery);
    if (!account) throw new Error(`Account "${acctQuery}" not found`);
    const winSpec = account.windows.find((w) => w.id === windowId);
    if (!winSpec) {
      throw new Error(
        `Window "${windowId}" not found on "${account.id}" (available: ${account.windows.map((w) => w.id).join(", ")})`,
      );
    }

    const usedFrac = parseFlexibleFraction(usedVal, "used-pct");
    const nowMs = Date.now();
    const resetsInRaw = values["resets-in"] ?? values["resets-in-hours"];
    const resetsInHours = resetsInRaw
      ? parseDurationHours(String(resetsInRaw), "--resets-in")
      : winSpec.duration_hours;

    const store = new FsStateStore(paths);
    store.recordSnapshot({
      account_id: account.id,
      window_id: windowId,
      probed_at_ms: nowMs,
      utilization: usedFrac,
      resets_at_ms: nowMs + resetsInHours * 3600 * 1000,
      raw_used: Number((usedFrac * 100).toFixed(2)),
      raw_limit: 100,
      status: "ok",
      latency_ms: 0,
    });
    process.stdout.write(
      `Recorded ${account.id}/${windowId} = ${pct(usedFrac)} (resets in ${formatHours(resetsInHours)}).\n`,
    );
    return;
  }

  if (subcmd === "daemon") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: { once: { type: "boolean", default: false } },
    });
    let probeInFlight = false;
    const tick = async (): Promise<number> => {
      if (probeInFlight) {
        const config = loadConfig(paths);
        return config.defaults.probe_interval_sec;
      }
      probeInFlight = true;
      try {
        const config = loadConfig(paths);
        const store = new FsStateStore(paths);
        store.reapDeadLeases();
        await probeAndRecordAccounts(config, store, paths);
        return config.defaults.probe_interval_sec;
      } finally {
        probeInFlight = false;
      }
    };

    const intervalSec = await tick();
    if (values.once) return;

    process.stdout.write(
      `[hungry-agents] Background poller active (interval=${intervalSec}s).\n`,
    );
    setInterval(() => {
      tick().catch((err) => {
        process.stderr.write(
          `[hungry-agents] Poller error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
    }, intervalSec * 1000);
    return;
  }

  if (subcmd === "status" || subcmd === "list") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: { json: { type: "boolean", default: false } },
    });
    const config = loadConfig(paths);
    const store = new FsStateStore(paths);
    const nowMs = Date.now();
    store.reapDeadLeases(nowMs);

    const rows = config.accounts.map((acct) => {
      const leases = store.getActiveLeases(acct.id);
      const windows = evaluateAccountWindows(
        acct,
        config.defaults,
        store,
        nowMs,
      );
      const healthSnap =
        acct.windows.length === 0
          ? store.getWindowQuote(acct.id, "__health__")
          : null;
      const maxOverage = accountMaxOverageUsd(acct);
      const overageLedger =
        maxOverage !== null
          ? loadOverageLedger(paths, acct.id, nowMs)
          : null;
      return {
        id: acct.id,
        cli: acct.cli,
        enabled: acct.enabled,
        included_only: acct.included_only,
        max_overage_usd: maxOverage,
        overage_attributed_usd: overageLedger?.attributed_usd ?? null,
        overage_period: overageLedger?.period ?? null,
        active_leases: leases.length,
        max_concurrency: acct.max_concurrency ?? null,
        local_health: healthSnap?.status ?? null,
        tiers: Object.keys(acct.models),
        windows,
      };
    });

    if (values.json) {
      process.stdout.write(JSON.stringify({ accounts: rows }, null, 2) + "\n");
      return;
    }

    if (rows.length === 0) {
      process.stdout.write(
        `No accounts configured yet.\nAdd your first account with: hungry-agents login <claude|grok|agy|cursor|opencode> [name]\n`,
      );
      return;
    }

    for (const r of rows) {
      const capTag = r.included_only ? "HARD-CAP(included-only)" : "SOFT-CAP";
      const overageTag =
        r.max_overage_usd !== null
          ? `paid-overflow=$${(r.overage_attributed_usd ?? 0).toFixed(2)}/$${r.max_overage_usd.toFixed(0)} (${r.overage_period ?? "?"})`
          : "paid-overflow=off";
      const leaseTag =
        r.max_concurrency !== null
          ? `leases=${r.active_leases}/${r.max_concurrency}`
          : `leases=${r.active_leases}`;
      process.stdout.write(
        `${r.enabled ? "*" : "-"} ${r.id} [${r.cli}]  ${capTag}  ${overageTag}  ${leaseTag}  tiers=${r.tiers.join(",")}\n`,
      );
      if (r.windows.length === 0) {
        process.stdout.write(
          `    local-slot: status=${r.local_health ?? "unprobed"}\n`,
        );
      }
      for (const w of r.windows) {
        const stateBadge = w.eligible ? "READY" : "HOLD ";
        const deltaStr =
          w.optimistic_delta > 0 ? `+${pct(w.optimistic_delta)}` : "+0.0%";
        const ageStr =
          w.probe_age_sec !== null
            ? `${Math.round(w.probe_age_sec)}s ago`
            : "never";
        process.stdout.write(
          `    [${stateBadge}] ${w.window_id.padEnd(14)} eff=${pct(w.effective_utilization).padStart(6)} (probe ${pct(w.probed_utilization)} ${deltaStr})  corridor=${pct(w.corridor_ceiling)}  hard=${pct(w.hard_limit)}  resets=${formatHours(w.remaining_hours).padStart(5)}  probed=${ageStr}\n`,
        );
        if (!w.eligible && w.disqualify_reason) {
          process.stdout.write(`            reason: ${w.disqualify_reason}\n`);
        }
      }
    }
    return;
  }

  if (subcmd === "project") {
    const action = rawArgv[1];
    const config = loadConfig(paths);

    if (action === "tags") {
      const tagsAction = rawArgv[2];
      const { values } = parseArgs({
        args: rawArgv.slice(3),
        options: { json: { type: "boolean", default: false } },
        allowPositionals: true,
      });
      const scope = resolveProjectScope(process.cwd(), config);

      if (tagsAction === "show") {
        if (values.json) {
          process.stdout.write(JSON.stringify(scope, null, 2) + "\n");
        } else {
          process.stdout.write(`Project scope (cwd=${scope.cwd}):\n`);
          process.stdout.write(
            `  git: ${scope.is_git_repo ? "yes" : "no"}  origin=${scope.origin_id ?? "(none)"}\n`,
          );
          process.stdout.write(
            `  tags: [${scope.tags.join(", ")}]  sources: [${scope.tag_sources.join(", ")}]\n`,
          );
        }
        return;
      }

      if (tagsAction === "set") {
        const rawTags = rawArgv[3];
        if (rawTags === undefined) {
          throw new Error(
            `Usage: hungry-agents project tags set <work,personal,...>`,
          );
        }
        if (!scope.toplevel) {
          throw new Error(
            `Not inside a git repository — cannot write ${REPO_SCOPE_FILENAME}`,
          );
        }
        const path = writeRepoScopeTags(scope.toplevel, parseTagList(rawTags));
        process.stdout.write(`Wrote ${path}\n`);
        return;
      }

      throw new Error(`Unknown project tags command "${tagsAction ?? ""}"`);
    }

    if (action === "origin") {
      const originAction = rawArgv[2];
      const { values, positionals } = parseArgs({
        args: rawArgv.slice(3),
        options: {
          tags: { type: "string" },
          json: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });

      if (originAction === "list") {
        const payload = config.projects;
        if (values.json) {
          process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
        } else {
          if (payload.length === 0) {
            process.stdout.write(`No global project origins configured.\n`);
          }
          for (const p of payload) {
            process.stdout.write(
              `  ${p.origin}  tags=[${p.tags.join(", ")}]\n`,
            );
          }
        }
        return;
      }

      if (originAction === "set") {
        const rawOrigin = positionals[0] ?? rawArgv[3];
        if (!rawOrigin) {
          throw new Error(
            `Usage: hungry-agents project origin set <origin-url-or-id> --tags work,personal`,
          );
        }
        if (values.tags === undefined) {
          throw new Error(`project origin set requires --tags`);
        }
        const origin = normalizeOriginUrl(rawOrigin);
        if (!origin) {
          throw new Error(`Could not normalize origin "${rawOrigin}"`);
        }
        const tags = parseTagList(String(values.tags));
        const idx = config.projects.findIndex((p) => p.origin === origin);
        const entry = { origin, tags };
        if (idx >= 0) config.projects[idx] = entry;
        else config.projects.push(entry);
        saveConfig(config, paths);
        process.stdout.write(
          `Saved project origin ${origin} tags=[${tags.join(", ")}]\n`,
        );
        return;
      }

      if (originAction === "rm") {
        const rawOrigin = positionals[0] ?? rawArgv[3];
        if (!rawOrigin) {
          throw new Error(`Usage: hungry-agents project origin rm <origin>`);
        }
        const origin = normalizeOriginUrl(rawOrigin) ?? rawOrigin.toLowerCase();
        const before = config.projects.length;
        config.projects = config.projects.filter((p) => p.origin !== origin);
        if (config.projects.length === before) {
          throw new Error(`No project origin "${origin}" in config`);
        }
        saveConfig(config, paths);
        process.stdout.write(`Removed project origin ${origin}\n`);
        return;
      }

      throw new Error(`Unknown project origin command "${originAction ?? ""}"`);
    }

    throw new Error(
      `Usage: hungry-agents project tags <show|set> | project origin <list|set|rm>`,
    );
  }

  if (subcmd === "explain" || subcmd === "pick") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        tier: { type: "string" },
        cli: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const config = loadConfig(paths);
    const store = new FsStateStore(paths);
    const tier = parseTierFlag(values.tier, config.defaults.default_tier);
    const cli = parseCliFlag(values.cli);
    await ensureFreshProbesForRouting(config, store, paths, { cli });
    const res = selectAccount(config, store, {
      tier,
      cli,
      worktreePath: process.cwd(),
    });
    emitScopeWarning((line) => process.stderr.write(line), res.scope_warning);

    if (subcmd === "pick" || values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      if (!res.chosen) process.exitCode = 1;
      return;
    }

    process.stdout.write(
      `Routing explanation (tier=${res.requested_tier}, cli=${res.requested_cli ?? "any"}):\n`,
    );
    if (res.project_scope.tags.length > 0) {
      process.stdout.write(
        `  Project tags: [${res.project_scope.tags.join(", ")}] (origin=${res.project_scope.origin_id ?? "n/a"})\n`,
      );
    }
    process.stdout.write(
      `  Selected: ${res.chosen ? `${res.chosen.account_id} (${res.chosen.cli}, role=${res.chosen.role}, score=${res.chosen.score.toFixed(4)})` : "NONE"}\n\n`,
    );
    for (const c of res.candidates) {
      if (c.eligible) {
        const cacheNote =
          c.cache_stickiness_bonus > 0
            ? ` (warm-cache +${c.cache_stickiness_bonus.toFixed(3)} for ~${Math.round(c.warm_cache_tokens / 1000)}k tok)`
            : "";
        process.stdout.write(
          `  [ELIGIBLE] ${c.account_id.padEnd(20)} cli=${c.cli.padEnd(8)} role=${c.role.padEnd(8)} score=${c.score.toFixed(4)}${cacheNote}\n`,
        );
      } else {
        process.stdout.write(
          `  [SKIP]     ${c.account_id.padEnd(20)} cli=${c.cli.padEnd(8)} role=${c.role.padEnd(8)} — ${c.disqualify_reason ?? "ineligible"}\n`,
        );
      }
    }
    return;
  }

  if (subcmd === "handoffs") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        all: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    const store = new FsStateStore(paths);
    const items = store.listUnclaimedHandoffs(
      values.all ? undefined : process.cwd(),
    );
    if (values.json) {
      process.stdout.write(JSON.stringify(items, null, 2) + "\n");
      return;
    }
    if (items.length === 0) {
      process.stdout.write(
        `No unclaimed per-lease handoffs ${values.all ? "on this machine" : "for current directory"}.\n`,
      );
      return;
    }
    for (const l of items) {
      process.stdout.write(
        `* lease=${l.lease_id}  from=${l.account_id} (${l.cli}/${l.tier})  state=${l.state}\n` +
          `    worktree: ${l.worktree_path}\n` +
          `    file:     ${l.handoff_path}\n`,
      );
    }
    return;
  }

  if (subcmd === "resume") {
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        tier: { type: "string" },
        cli: { type: "string" },
        prompt: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const store = new FsStateStore(paths);
    let leaseId = positionals[0];
    if (!leaseId) {
      const unclaimed = store.listUnclaimedHandoffs(process.cwd());
      if (unclaimed.length === 0) {
        throw new Error(`No unclaimed handoffs found in ${process.cwd()}`);
      }
      if (unclaimed.length > 1) {
        throw new Error(
          `Multiple unclaimed handoffs in ${process.cwd()} (${unclaimed.map((u) => u.lease_id.slice(0, 8)).join(", ")}); specify hungry-agents resume <lease-id>`,
        );
      }
      leaseId = unclaimed[0]!.lease_id;
    } else {
      // Allow prefix matching on lease_id
      const match = store
        .listAllLeases()
        .find((l) => l.lease_id === leaseId || l.lease_id.startsWith(leaseId!));
      if (!match) throw new Error(`Lease "${leaseId}" not found`);
      leaseId = match.lease_id;
    }

    const fromLease = store.getLease(leaseId)!;
    const config = loadConfig(paths);
    const res = await runDispatch(
      {
        tier: parseTierFlag(values.tier, fromLease.tier),
        cli: parseCliFlag(values.cli),
        prompt:
          typeof values.prompt === "string"
            ? values.prompt
            : "Continue the task from the attached quota-rollover handoff.",
        resumeLeaseId: leaseId,
      },
      paths,
    );
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (subcmd === "which") {
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        tier: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const cli = parseCliFlag(positionals[0]);
    if (!cli) {
      throw new Error(
        `Usage: hungry-agents which <claude|grok|agy|cursor|opencode> [--tier <tier>]`,
      );
    }
    const config = loadConfig(paths);
    const tier = parseTierFlag(values.tier, config.defaults.default_tier);
    const store = new FsStateStore(paths);
    await ensureFreshProbesForRouting(config, store, paths, { cli });
    const routing = selectAccount(config, store, {
      cli,
      tier,
      worktreePath: process.cwd(),
    });

    const realBin = resolveUpstreamBinary(
      HARNESS_BINARY_NAMES[cli],
      paths.shimsDir,
    );
    const shimFile = join(
      paths.shimsDir,
      process.platform === "win32"
        ? `${HARNESS_BINARY_NAMES[cli]}.cmd`
        : HARNESS_BINARY_NAMES[cli],
    );
    const shimActiveOnPath = (process.env.PATH ?? "")
      .split(delimiter)
      .some(
        (d) =>
          normalizePathForComparison(d) ===
          normalizePathForComparison(paths.shimsDir),
      );

    let previewArgs: string[] = [];
    let previewEnv: Record<string, string | undefined> = {};
    if (routing.chosen) {
      const acct = config.accounts.find(
        (a) => a.id === routing.chosen!.account_id,
      )!;
      const dummyLease: LeaseRecord = {
        lease_id: "dry-run-lease",
        parent_lease_id: null,
        account_id: acct.id,
        cli,
        tier,
        model_id: routing.chosen.model_spec.model ?? null,
        pid: process.pid,
        host: "local",
        worktree_path: process.cwd(),
        state: "ACTIVE" as const,
        grace_remaining: config.defaults.wrap_up_grace_calls,
        started_at_ms: Date.now(),
        heartbeat_at_ms: Date.now(),
        ended_at_ms: null,
        exit_code: null,
        estimated_cached_tokens: 0,
        handoff_path: null,
        handoff_claimed_by: null,
        billed_message_ids: [],
        turns: [],
      };
      const launch = prepareSessionLaunchConfig({
        account: acct,
        modelSpec: routing.chosen.model_spec,
        lease: dummyLease,
        handoffFilePath: store.handoffFilePath(dummyLease.lease_id),
        userArgv: [],
        paths,
        baseEnv: {},
      });
      previewArgs = launch.finalArgv;
      previewEnv = launch.env;
    }

    const report = {
      cli,
      tier,
      shim_path: existsSync(shimFile) ? shimFile : null,
      shim_active_on_path: shimActiveOnPath,
      selected_account: routing.chosen?.account_id ?? null,
      injected_env: previewEnv,
      injected_args: previewArgs,
      upstream_binary: realBin,
    };

    if (values.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      return;
    }

    process.stdout.write(
      `CLI resolution for "${cli}" (tier=${tier}):\n` +
        `  1. Shim:      ${report.shim_path ?? "(not installed)"} (${shimActiveOnPath ? "active on PATH" : "NOT on PATH"})\n` +
        `  2. Account:   ${report.selected_account ?? "NONE (passthrough if 0 accounts registered)"}\n` +
        `  3. Env:       ${JSON.stringify(report.injected_env)}\n` +
        `  4. Args:      ${report.injected_args.join(" ") || "(none)"}\n` +
        `  5. Real bin:  ${report.upstream_binary ?? "NOT FOUND"}\n`,
    );
    return;
  }

  if (subcmd === "doctor") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: { json: { type: "boolean", default: false } },
    });
    const res = runDoctor(paths);
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      for (const c of res.checks) {
        const tag =
          c.status === "pass"
            ? "[PASS]"
            : c.status === "warn"
              ? "[WARN]"
              : "[FAIL]";
        process.stdout.write(`${tag} ${c.name.padEnd(22)} ${c.detail}\n`);
      }
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (subcmd === "mailbox") {
    const mbSub = rawArgv[1];
    if (!mbSub) {
      throw new Error(
        `Usage: hungry-agents mailbox <send|post|status|tail|vacuum> ...`,
      );
    }
    const store = new FsStateStore(paths);

    if (mbSub === "send") {
      const { values } = parseArgs({
        args: rawArgv.slice(2),
        options: {
          to: { type: "string" },
          body: { type: "string" },
          kind: { type: "string" },
          deliver: { type: "string" },
          "from-lease": { type: "string" },
          "metadata-json": { type: "string" },
          json: { type: "boolean", default: false },
        },
      });
      const to = values.to;
      const body = values.body;
      if (typeof to !== "string" || typeof body !== "string") {
        throw new Error(`mailbox send requires --to <lease> --body <text>`);
      }
      const kind =
        typeof values.kind === "string"
          ? (values.kind as MessageKind)
          : undefined;
      if (kind && !MESSAGE_KINDS.includes(kind)) {
        throw new Error(`Invalid --kind (expected ${MESSAGE_KINDS.join(", ")})`);
      }
      const res = await runMailboxSend(store, paths, {
        to_lease_id: to,
        body,
        kind,
        deliver:
          typeof values.deliver === "string" ? values.deliver : undefined,
        from_lease_id:
          typeof values["from-lease"] === "string"
            ? values["from-lease"]
            : undefined,
        metadata_json:
          typeof values["metadata-json"] === "string"
            ? values["metadata-json"]
            : undefined,
      });
      if (values.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        let line = `Sent ${res.message_id} (root=${res.root_lease_id})`;
        if (res.terminal_deliver) {
          line += res.terminal_deliver.delivered
            ? " [terminal wake ok]"
            : ` [terminal: ${res.terminal_deliver.detail}]`;
        }
        process.stdout.write(line + "\n");
      }
      return;
    }

    if (mbSub === "post") {
      const { values } = parseArgs({
        args: rawArgv.slice(2),
        options: {
          body: { type: "string" },
          kind: { type: "string" },
          outcome: { type: "string" },
          "spawn-id": { type: "string" },
          "from-lease": { type: "string" },
          "metadata-json": { type: "string" },
          json: { type: "boolean", default: false },
        },
      });
      if (typeof values.body !== "string") {
        throw new Error(`mailbox post requires --body <text>`);
      }
      const kind =
        typeof values.kind === "string"
          ? (values.kind as MessageKind)
          : undefined;
      const res = runMailboxPost(store, paths, {
        body: values.body,
        kind,
        outcome:
          typeof values.outcome === "string"
            ? (values.outcome as ResultOutcome)
            : undefined,
        spawn_id:
          typeof values["spawn-id"] === "string"
            ? values["spawn-id"]
            : undefined,
        from_lease_id:
          typeof values["from-lease"] === "string"
            ? values["from-lease"]
            : undefined,
        metadata_json:
          typeof values["metadata-json"] === "string"
            ? values["metadata-json"]
            : undefined,
      });
      if (values.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        process.stdout.write(
          `Posted ${res.message_id} (root=${res.root_lease_id})\n`,
        );
      }
      return;
    }

    if (mbSub === "status") {
      const { values } = parseArgs({
        args: rawArgv.slice(2),
        options: {
          root: { type: "string" },
          all: { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
      });
      const res = runMailboxStatus(store, paths, {
        root_lease_id:
          typeof values.root === "string" ? values.root : undefined,
        all: values.all === true,
      });
      if (values.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else if (res.scope === "global") {
        if (res.streams.length === 0) {
          process.stdout.write(
            `No orchestration streams in ${res.mailbox_db}.\n`,
          );
        } else {
          for (const stream of res.streams) {
            process.stdout.write(`## root ${stream.root_lease_id}\n`);
            if (stream.children.length === 0) {
              process.stdout.write("  (no child sessions)\n");
              continue;
            }
            for (const c of stream.children) {
              process.stdout.write(
                `* ${c.child_lease_id.slice(0, 8)}… ${c.cli}/${c.tier}@${c.account_id} ` +
                  `pid=${c.pid} alive=${c.process_alive} suspicion=${c.suspicion}\n` +
                  `    unread→child=${c.unread_to_child} unread→parent=${c.unread_to_parent} ` +
                  `result=${c.has_result} tail_fallback=${c.tail_available}\n` +
                  `    ${c.suspicion_detail}\n`,
              );
            }
          }
        }
      } else if (res.children.length === 0) {
        process.stdout.write(`No child sessions under root ${res.root_lease_id}.\n`);
      } else {
        for (const c of res.children) {
          process.stdout.write(
            `* ${c.child_lease_id.slice(0, 8)}… ${c.cli}/${c.tier}@${c.account_id} ` +
              `pid=${c.pid} alive=${c.process_alive} suspicion=${c.suspicion}\n` +
              `    unread→child=${c.unread_to_child} unread→parent=${c.unread_to_parent} ` +
              `result=${c.has_result} tail_fallback=${c.tail_available}\n` +
              `    ${c.suspicion_detail}\n`,
          );
        }
      }
      return;
    }

    if (mbSub === "tail") {
      const { values } = parseArgs({
        args: rawArgv.slice(2),
        options: {
          child: { type: "string" },
          lines: { type: "string" },
          root: { type: "string" },
          json: { type: "boolean", default: false },
        },
      });
      if (typeof values.child !== "string") {
        throw new Error(`mailbox tail requires --child <lease-id>`);
      }
      const res = runMailboxTail(store, paths, {
        child_lease_id: values.child,
        lines: values.lines ? Number(values.lines) : undefined,
        root_lease_id:
          typeof values.root === "string" ? values.root : undefined,
      });
      if (values.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        if (res.path) process.stderr.write(`# ${res.source}: ${res.path}\n`);
        process.stdout.write(res.text + "\n");
      }
      return;
    }

    if (mbSub === "backends") {
      const { values } = parseArgs({
        args: rawArgv.slice(2),
        options: { json: { type: "boolean", default: false } },
      });
      const list = listTerminalBackends(paths);
      if (values.json) {
        process.stdout.write(JSON.stringify({ backends: list }, null, 2) + "\n");
      } else {
        for (const b of list) {
          process.stdout.write(
            `${b.available ? "[on]" : "[--]"} ${b.id.padEnd(12)} ${b.label}\n`,
          );
        }
      }
      return;
    }

    if (mbSub === "vacuum") {
      const { values } = parseArgs({
        args: rawArgv.slice(2),
        options: {
          root: { type: "string" },
          "older-than-days": { type: "string" },
          "no-compact": { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
      });
      const res = runMailboxVacuum(paths, {
        root_lease_id:
          typeof values.root === "string" ? values.root : undefined,
        older_than_days: values["older-than-days"]
          ? Number(values["older-than-days"])
          : undefined,
        compact: values["no-compact"] !== true,
      });
      if (values.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        process.stdout.write(
          `Vacuumed ${res.messages} message(s) and ${res.acks} ack(s) older than ${res.cutoff_ms}.\n`,
        );
      }
      return;
    }

    throw new Error(`Unknown mailbox subcommand "${mbSub}"`);
  }

  if (subcmd === "spawn") {
    const dashDashIdx = rawArgv.indexOf("--");
    const ownArgs =
      dashDashIdx === -1 ? rawArgv.slice(1) : rawArgv.slice(1, dashDashIdx);
    const passthrough =
      dashDashIdx === -1 ? [] : rawArgv.slice(dashDashIdx + 1);

    const { values } = parseArgs({
      args: ownArgs,
      options: {
        tier: { type: "string" },
        cli: { type: "string" },
        prompt: { type: "string" },
        "spec-file": { type: "string" },
        "parent-lease": { type: "string" },
        "terminal-backend": { type: "string" },
        detach: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    const config = loadConfig(paths);
    const res = await runSpawn(
      {
        tier: parseTierFlag(values.tier, config.defaults.default_tier),
        cli: parseCliFlag(values.cli),
        prompt: typeof values.prompt === "string" ? values.prompt : undefined,
        specFile:
          typeof values["spec-file"] === "string"
            ? values["spec-file"]
            : undefined,
        parent_lease_id:
          typeof values["parent-lease"] === "string"
            ? values["parent-lease"]
            : undefined,
        terminal_backend:
          typeof values["terminal-backend"] === "string"
            ? values["terminal-backend"]
            : undefined,
        detach: values.detach === true,
        extraArgs: passthrough,
      },
      paths,
    );
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (subcmd === "dispatch") {
    const dashDashIdx = rawArgv.indexOf("--");
    const ownArgs =
      dashDashIdx === -1 ? rawArgv.slice(1) : rawArgv.slice(1, dashDashIdx);
    const passthrough =
      dashDashIdx === -1 ? [] : rawArgv.slice(dashDashIdx + 1);

    const { values } = parseArgs({
      args: ownArgs,
      options: {
        tier: { type: "string" },
        cli: { type: "string" },
        prompt: { type: "string" },
        "spec-file": { type: "string" },
        "resume-lease": { type: "string" },
        "max-rollovers": { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const config = loadConfig(paths);
    const res = await runDispatch(
      {
        tier: parseTierFlag(values.tier, config.defaults.default_tier),
        cli: parseCliFlag(values.cli),
        prompt: typeof values.prompt === "string" ? values.prompt : undefined,
        specFile:
          typeof values["spec-file"] === "string"
            ? values["spec-file"]
            : undefined,
        resumeLeaseId:
          typeof values["resume-lease"] === "string"
            ? values["resume-lease"]
            : undefined,
        maxRollovers: values["max-rollovers"]
          ? Number(values["max-rollovers"])
          : undefined,
        extraArgs: passthrough,
      },
      paths,
    );
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  throw new Error(`Unknown command "${subcmd}". Run "hungry-agents --help".`);
}

runCli().catch((err) => {
  process.stderr.write(
    `Error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
