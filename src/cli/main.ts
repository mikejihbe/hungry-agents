import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import {
  probeAndRecordAccounts,
  probeSingleAccount,
} from "../collectors/index.js";
import {
  loadConfig,
  writeStarterConfigIfMissing,
} from "../config/schema.js";
import { StateStore } from "../db/store.js";
import {
  normalizePathForComparison,
  resolveHungryPaths,
} from "../paths.js";
import {
  evaluateAccountWindows,
  selectAccount,
} from "../scheduler/engine.js";
import { prepareSessionLaunchConfig } from "../shims/profile-setup.js";
import { resolveUpstreamBinary } from "../shims/resolve-binary.js";
import {
  CAPABILITY_TIERS,
  CapabilityTier,
  HARNESS_IDS,
  HarnessId,
} from "../types.js";
import { mapCliToOrcaAgentId, runDispatch } from "./dispatch.js";
import { runDoctor } from "./doctor.js";
import { runInstall, runUninstall } from "./installer.js";

const HELP_TEXT = `hungry-agents v0.1.0 — Quota-paced multi-account agent scheduler & CLI shim

Usage:
  hungry-agents <command> [options]

Setup & Lifecycle:
  init [--force]                         Create starter ~/.config/hungry-agents/config.toml
  install [--no-modify-path] [--no-orca] [--daemon] [--clis a,b]
                                         Install PATH shims, hooks, skill, and optional poller
  uninstall [--purge-state] [--purge-profiles]
                                         Cleanly remove shims, RC PATH block, and hooks
  login <account-id>                     Run interactive OAuth login inside isolated account profile

Telemetry & Pacing:
  probe [<account-id>] [--debug] [--json]
                                         Poll live quota usage and reconcile optimistic ledger
  set-quota <account-id> <window-id> <used-pct> [--resets-in-hours <h>]
                                         Manually record a quota percentage (0..100)
  daemon [--once]                        Run periodic background probe loop

Scheduling & Introspection:
  status [--json]                        Show live utilization, pace corridors, and active leases
  explain [--tier <t>] [--cli <c>] [--last] [--json]
                                         Explain EDF scores and disqualification reasons
  pick [--tier <t>] [--cli <c>] [--json] Select optimal healthy account/harness
  dispatch [--tier <t>] [--cli <c>] [--orca] [--prompt <text>] [--spec-file <path>]
                                         Dispatch task (via Orca worker-start or standalone rollover)
  which <cli> [--tier <t>] [--json]      Show [shim] -> [account + env + args] -> [real binary]
  config [dump] [--json]                 Print validated effective config & resolved XDG paths
  doctor [--json]                        Verify Node, config, SQLite WAL, PATH shims, and CLIs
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
      `Invalid --cli "${val}". Expected one of: ${HARNESS_IDS.join(", ")}`,
    );
  }
  return val as HarnessId;
}

async function runCli(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const subcmd = rawArgv[0];

  if (!subcmd || subcmd === "-h" || subcmd === "--help" || subcmd === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const paths = resolveHungryPaths();

  if (subcmd === "init") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: { force: { type: "boolean", default: false } },
    });
    const res = writeStarterConfigIfMissing(paths, Boolean(values.force));
    const store = new StateStore(paths.dbFile);
    store.close();
    process.stdout.write(
      res.created
        ? `Created starter config at ${res.path}\nInitialized SQLite state DB at ${paths.dbFile}\n`
        : `Config already exists at ${res.path} (pass --force to overwrite).\n`,
    );
    return;
  }

  if (subcmd === "install") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        "no-modify-path": { type: "boolean", default: false },
        "no-orca": { type: "boolean", default: false },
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
      configureOrca: !values["no-orca"],
      installDaemon: Boolean(values.daemon),
    });
    if (values.json) {
      process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
      return;
    }
    process.stdout.write(
      `Installed hungry-agents:\n` +
        `  Config:      ${paths.configFile}\n` +
        `  State DB:    ${paths.dbFile}\n` +
        `  Shims dir:   ${manifest.shims_dir} (${manifest.shimmed_clis.join(", ")})\n` +
        `  Shell RCs:   ${manifest.modified_rc_files.join(", ") || "(skipped)"}\n` +
        `  Skill link:  ${manifest.skill_symlink ?? "(already present or skipped)"}\n` +
        `\nNext steps:\n` +
        `  1. Authenticate isolated profiles: hungry-agents login <account-id>\n` +
        `  2. Poll live quotas:               hungry-agents probe\n` +
        `  3. Verify setup:                   hungry-agents doctor\n`,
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
    const accountId = rawArgv[1];
    if (!accountId) {
      throw new Error(`Usage: hungry-agents login <account-id>`);
    }
    const config = loadConfig(paths);
    const account = config.accounts.find((a) => a.id === accountId);
    if (!account) {
      throw new Error(`Account "${accountId}" not found in ${paths.configFile}`);
    }
    const realBin = resolveUpstreamBinary(account.cli, paths.shimsDir);
    if (!realBin) {
      throw new Error(`Upstream binary "${account.cli}" not found on PATH`);
    }
    const profileDir =
      account.profile_dir ?? join(paths.profilesDir, account.id);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...account.env,
    };
    let loginArgs: string[] = [];
    if (account.cli === "claude") {
      env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR ?? profileDir;
      loginArgs = ["login"];
    } else if (account.cli === "grok") {
      env.GROK_AUTH_PATH = env.GROK_AUTH_PATH ?? join(profileDir, "auth.json");
      loginArgs = ["login", "--leader-socket", join(profileDir, "leader.sock")];
    } else if (account.cli === "opencode") {
      env.OPENCODE_CONFIG_DIR = env.OPENCODE_CONFIG_DIR ?? profileDir;
      loginArgs = ["auth", "login"];
    } else if (account.cli === "agy") {
      loginArgs = [];
    }

    process.stdout.write(
      `Launching "${account.cli}" login for isolated profile "${account.id}" (${profileDir})...\n`,
    );
    const child = spawn(realBin, loginArgs, { stdio: "inherit", env });
    await new Promise<void>((resolvePromise) => {
      child.on("close", () => resolvePromise());
    });
    return;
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
    const filterAccountId = positionals[0];
    const config = loadConfig(paths);
    if (
      filterAccountId &&
      !config.accounts.some((a) => a.id === filterAccountId)
    ) {
      throw new Error(
        `Account "${filterAccountId}" not found in ${paths.configFile}`,
      );
    }

    const store = new StateStore(paths.dbFile);
    try {
      const results = await probeAndRecordAccounts(
        config,
        store,
        paths,
        filterAccountId,
      );
      if (values.json) {
        const out = values.debug
          ? results
          : results.map(({ debug_payload: _dbg, ...rest }) => rest);
        process.stdout.write(JSON.stringify(out, null, 2) + "\n");
        return;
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
    } finally {
      store.close();
    }
    return;
  }

  if (subcmd === "set-quota") {
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        "resets-in-hours": { type: "string" },
      },
      allowPositionals: true,
    });
    const [accountId, windowId, usedPctStr] = positionals;
    if (!accountId || !windowId || usedPctStr === undefined) {
      throw new Error(
        `Usage: hungry-agents set-quota <account-id> <window-id> <used-percent-0-to-100> [--resets-in-hours <h>]`,
      );
    }
    const config = loadConfig(paths);
    const account = config.accounts.find((a) => a.id === accountId);
    if (!account) {
      throw new Error(`Account "${accountId}" not found`);
    }
    const winSpec = account.windows.find((w) => w.id === windowId);
    if (!winSpec) {
      throw new Error(
        `Window "${windowId}" not found on account "${accountId}" (available: ${account.windows.map((w) => w.id).join(", ")})`,
      );
    }
    const usedPct = Number(usedPctStr);
    if (!Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) {
      throw new Error(`used-percent must be a number between 0 and 100`);
    }
    const nowMs = Date.now();
    const resetsInHours = values["resets-in-hours"]
      ? Number(values["resets-in-hours"])
      : winSpec.duration_hours;
    const resetsAtMs = nowMs + resetsInHours * 3600 * 1000;

    const store = new StateStore(paths.dbFile);
    store.recordSnapshot({
      account_id: accountId,
      window_id: windowId,
      probed_at_ms: nowMs,
      utilization: usedPct / 100.0,
      resets_at_ms: resetsAtMs,
      raw_used: usedPct,
      raw_limit: 100,
      status: "ok",
      latency_ms: 0,
    });
    store.close();
    process.stdout.write(
      `Recorded ${accountId}/${windowId} = ${usedPct.toFixed(1)}% (resets in ${resetsInHours}h).\n`,
    );
    return;
  }

  if (subcmd === "daemon") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: { once: { type: "boolean", default: false } },
    });
    const tick = async () => {
      const config = loadConfig(paths);
      const store = new StateStore(paths.dbFile);
      try {
        store.reapDeadLeases();
        store.pruneHistoricalRows();
        await probeAndRecordAccounts(config, store, paths);
      } finally {
        store.close();
      }
      return config.defaults.probe_interval_sec;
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

  if (subcmd === "status") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: { json: { type: "boolean", default: false } },
    });
    const config = loadConfig(paths);
    const store = new StateStore(paths.dbFile);
    const nowMs = Date.now();
    store.reapDeadLeases(nowMs);

    try {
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
            ? store.getLatestSnapshot(acct.id, "__health__")
            : null;
        return {
          id: acct.id,
          cli: acct.cli,
          enabled: acct.enabled,
          overage_capable: acct.overage_capable,
          active_leases: leases.length,
          max_concurrency: acct.max_concurrency ?? null,
          local_health: healthSnap?.status ?? null,
          windows,
        };
      });

      if (values.json) {
        process.stdout.write(JSON.stringify({ accounts: rows }, null, 2) + "\n");
        return;
      }

      for (const r of rows) {
        const capTag = r.overage_capable ? "HARD-CAP(no-overage)" : "SOFT-CAP";
        const leaseTag =
          r.max_concurrency !== null
            ? `leases=${r.active_leases}/${r.max_concurrency}`
            : `leases=${r.active_leases}`;
        process.stdout.write(
          `${r.enabled ? "*" : "-"} ${r.id} [${r.cli}]  ${capTag}  ${leaseTag}\n`,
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
            w.probe_age_sec !== null ? `${Math.round(w.probe_age_sec)}s ago` : "never";
          process.stdout.write(
            `    [${stateBadge}] ${w.window_id.padEnd(14)} eff=${pct(w.effective_utilization).padStart(6)} (probe ${pct(w.probed_utilization)} ${deltaStr})  corridor=${pct(w.corridor_ceiling)}  hard=${pct(w.hard_limit)}  resets=${formatHours(w.remaining_hours).padStart(5)}  probed=${ageStr}\n`,
          );
          if (!w.eligible && w.disqualify_reason) {
            process.stdout.write(`            reason: ${w.disqualify_reason}\n`);
          }
        }
      }
    } finally {
      store.close();
    }
    return;
  }

  if (subcmd === "explain" || subcmd === "pick") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: {
        tier: { type: "string" },
        cli: { type: "string" },
        last: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    const config = loadConfig(paths);
    const store = new StateStore(paths.dbFile);
    try {
      if (subcmd === "explain" && values.last) {
        const last = store.getLastRoutingDecision();
        if (values.json) {
          process.stdout.write(JSON.stringify(last, null, 2) + "\n");
        } else if (!last) {
          process.stdout.write("No routing decisions recorded yet.\n");
        } else {
          process.stdout.write(
            `Last decision (#${last.id} at ${new Date(last.decided_at_ms).toISOString()}, surface=${last.surface}, tier=${last.req_tier}, cli=${last.req_cli ?? "any"}):\n` +
              `  Chosen: ${last.chosen_account_id ?? "NONE"}\n` +
              `  Candidates: ${JSON.stringify(last.candidates, null, 2)}\n`,
          );
        }
        return;
      }

      const tier = parseTierFlag(values.tier, config.defaults.default_tier);
      const cli = parseCliFlag(values.cli);
      const res = selectAccount(config, store, {
        tier,
        cli,
        worktreePath: process.cwd(),
        surface: "explain",
        recordDecision: subcmd === "pick",
      });

      if (subcmd === "pick" || values.json) {
        const payload = {
          ...res,
          orca_agent_id: res.chosen
            ? mapCliToOrcaAgentId(res.chosen.cli)
            : null,
        };
        process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
        if (!res.chosen) process.exitCode = 1;
        return;
      }

      process.stdout.write(
        `Routing explanation (tier=${res.requested_tier}, cli=${res.requested_cli ?? "any"}):\n`,
      );
      process.stdout.write(
        `  Selected: ${res.chosen ? `${res.chosen.account_id} (${res.chosen.cli}, role=${res.chosen.role}, score=${res.chosen.score.toFixed(4)})` : "NONE"}\n\n`,
      );
      for (const c of res.candidates) {
        if (c.eligible) {
          process.stdout.write(
            `  [ELIGIBLE] ${c.account_id.padEnd(20)} cli=${c.cli.padEnd(8)} role=${c.role.padEnd(8)} score=${c.score.toFixed(4)}${c.sticky ? " (sticky)" : ""}\n`,
          );
        } else {
          process.stdout.write(
            `  [SKIP]     ${c.account_id.padEnd(20)} cli=${c.cli.padEnd(8)} role=${c.role.padEnd(8)} — ${c.disqualify_reason ?? "ineligible"}\n`,
          );
        }
      }
    } finally {
      store.close();
    }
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
        `Usage: hungry-agents which <claude|grok|agy|opencode> [--tier <tier>]`,
      );
    }
    const config = loadConfig(paths);
    const tier = parseTierFlag(values.tier, config.defaults.default_tier);
    const store = new StateStore(paths.dbFile);
    let routing;
    try {
      routing = selectAccount(config, store, {
        cli,
        tier,
        worktreePath: process.cwd(),
        recordDecision: false,
      });
    } finally {
      store.close();
    }

    const realBin = resolveUpstreamBinary(cli, paths.shimsDir);
    const shimFile = join(
      paths.shimsDir,
      process.platform === "win32" ? `${cli}.cmd` : cli,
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
      const dummyLease = {
        lease_id: "<dry-run-lease>",
        account_id: acct.id,
        cli,
        tier,
        model_id: routing.chosen.model_spec.model ?? null,
        pid: process.pid,
        host: "local",
        worktree_path: process.cwd(),
        orca_handle: null,
        state: "ACTIVE" as const,
        grace_remaining: config.defaults.wrap_up_grace_calls,
        started_at_ms: Date.now(),
        heartbeat_at_ms: Date.now(),
        ended_at_ms: null,
        exit_code: null,
      };
      const launch = prepareSessionLaunchConfig({
        account: acct,
        modelSpec: routing.chosen.model_spec,
        lease: dummyLease,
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
        `  2. Account:   ${report.selected_account ?? "NONE ELIGIBLE"}\n` +
        `  3. Env:       ${JSON.stringify(report.injected_env)}\n` +
        `  4. Args:      ${report.injected_args.join(" ") || "(none)"}\n` +
        `  5. Real bin:  ${report.upstream_binary ?? "NOT FOUND"}\n`,
    );
    return;
  }

  if (subcmd === "config") {
    const { values } = parseArgs({
      args: rawArgv.slice(1),
      options: { json: { type: "boolean", default: false } },
      allowPositionals: true,
    });
    const config = loadConfig(paths);
    const out = { paths, config };
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    void values;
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
        orca: { type: "boolean", default: false },
        prompt: { type: "string" },
        "spec-file": { type: "string" },
        "task-title": { type: "string" },
        worktree: { type: "string" },
        "max-rollovers": { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const config = loadConfig(paths);
    const res = runDispatch(
      {
        tier: parseTierFlag(values.tier, config.defaults.default_tier),
        cli: parseCliFlag(values.cli),
        orca: Boolean(values.orca),
        prompt: typeof values.prompt === "string" ? values.prompt : undefined,
        specFile:
          typeof values["spec-file"] === "string"
            ? values["spec-file"]
            : undefined,
        taskTitle:
          typeof values["task-title"] === "string"
            ? values["task-title"]
            : undefined,
        worktree:
          typeof values.worktree === "string" ? values.worktree : undefined,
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

  // Internal helper for single-account debug probing without DB mutation if needed
  if (subcmd === "_probe-raw") {
    const accountId = rawArgv[1];
    const config = loadConfig(paths);
    const acct = config.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error(`Unknown account: ${accountId}`);
    const res = await probeSingleAccount(acct, paths);
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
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
