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
import { ensureOpenCodeProviderConfig, prepareSessionLaunchConfig } from "../../shims/profile-setup.js";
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

export async function tryTelemetryCommands(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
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
    return true;
  }

  if (results.length === 0) {
    process.stdout.write(
      `No accounts registered yet. Run "hungry-agents login <cli> [name]" first.\n`,
    );
    return true;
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
  return true;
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
  return true;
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
  if (values.once) return true;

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
  return true;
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
    return true;
  }

  if (rows.length === 0) {
    process.stdout.write(
      `No accounts configured yet.\nAdd your first account with: hungry-agents login <claude|grok|agy|cursor|opencode> [name]\n`,
    );
    return true;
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
  return true;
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
    return true;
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
  return true;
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
    return true;
  }
  if (items.length === 0) {
    process.stdout.write(
      `No unclaimed per-lease handoffs ${values.all ? "on this machine" : "for current directory"}.\n`,
    );
    return true;
  }
  for (const l of items) {
    process.stdout.write(
      `* lease=${l.lease_id}  from=${l.account_id} (${l.cli}/${l.tier})  state=${l.state}\n` +
        `    worktree: ${l.worktree_path}\n` +
        `    file:     ${l.handoff_path}\n`,
    );
  }
  return true;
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
  return true;
}

  return false;
}
