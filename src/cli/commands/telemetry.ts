import { parseArgs } from "node:util";
import { probeAndRecordAccounts } from "../../collectors/index.js";
import { formatRetryCountdown } from "../../collectors/rate-limit.js";
import {
  parseDurationHours,
  parseFlexibleFraction,
  resolveAccountLookup,
} from "../../config/mutate.js";
import { loadConfig } from "../../config/schema.js";
import { HungryPaths } from "../../paths.js";
import { evaluateAccountWindows, selectAccount } from "../../scheduler/engine.js";
import { FsStateStore } from "../../state/fs-store.js";
import { emitScopeWarning } from "../../project/scope.js";
import { loadOverageLedger } from "../../overage/ledger.js";
import { accountMaxOverageUsd } from "../../overage/account.js";
import { runDispatch } from "../dispatch.js";
import { ensureFreshProbesForRouting } from "../../scheduler/probe-refresh.js";
import { parseCliFlag, parseTierFlag } from "../flags.js";
import { formatHours, pct } from "../help.js";
import { renderStatusReport, StatusAccountRow } from "../status-view.js";
import { supportsColor } from "../terminal.js";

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
      force: { type: "boolean", default: false },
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
    { force: values.force },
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
    options: {
      json: { type: "boolean", default: false },
      cached: { type: "boolean", default: false },
      color: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
    },
  });
  const config = loadConfig(paths);
  const store = new FsStateStore(paths);
  const nowMs = Date.now();
  store.reapDeadLeases(nowMs);

  if (!values.cached) {
    await probeAndRecordAccounts(config, store, paths);
  }

  const rows: StatusAccountRow[] = config.accounts.map((acct) => {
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
    const quotaFile = store.getAccountQuotaFile(acct.id);
    const rl =
      quotaFile?.rate_limit ??
      store.getActiveAccountRateLimit(acct.id, nowMs);
    const rateLimitNote = rl
      ? rl.retry_at_ms > nowMs
        ? `usage probe throttled (HTTP 429) — estimating from prior state; next probe in ${formatRetryCountdown(rl.retry_at_ms, nowMs)}`
        : `usage probe throttled (HTTP 429) — estimating from prior state`
      : null;
    return {
      id: acct.id,
      cli: acct.cli,
      enabled: acct.enabled,
      tags: acct.tags,
      included_only: acct.included_only,
      max_overage_usd: maxOverage,
      overage_attributed_usd: overageLedger?.attributed_usd ?? null,
      overage_period: overageLedger?.period ?? null,
      active_leases: leases.length,
      max_concurrency: acct.max_concurrency ?? null,
      local_health: healthSnap?.status ?? null,
      local_health_error: healthSnap?.error_msg ?? null,
      rate_limit_note: rateLimitNote,
      tiers: Object.keys(acct.models),
      windows,
    };
  });

  if (values.json) {
    process.stdout.write(JSON.stringify({ accounts: rows }, null, 2) + "\n");
    return true;
  }

  process.stdout.write(
    renderStatusReport(rows, {
      color: supportsColor({
        colorFlag: values.color,
        noColorFlag: values["no-color"],
      }),
      columns: process.stdout.columns,
      maxProbeStalenessSec: config.defaults.max_probe_staleness_sec,
    }),
  );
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
