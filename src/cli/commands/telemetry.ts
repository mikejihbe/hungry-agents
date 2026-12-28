import { probeAndRecordAccounts } from "../../collectors/index.js";
import { formatRetryCountdown } from "../../collectors/rate-limit.js";
import { parseDurationHours, parseFlexibleFraction } from "../../config/mutate.js";
import { loadConfig } from "../../config/schema.js";
import { accountMaxOverageUsd } from "../../overage/account.js";
import { loadOverageLedger } from "../../overage/ledger.js";
import { emitScopeWarning } from "../../project/scope.js";
import { evaluateAccountWindows, type selectAccount } from "../../scheduler/engine.js";
import { FsStateStore } from "../../state/fs-store.js";
import type { AccountSpec } from "../../types.js";
import {
  type Command,
  command,
  flag,
  type Invocation,
  JSON_FLAG,
  note,
  option,
  ROUTING_OPTIONS,
  say,
  sayJson,
} from "../command.js";
import { requireAccount } from "../errors.js";
import { renderStatusReport, type StatusAccountRow } from "../status-view.js";
import { formatHours, pct, supportsColor } from "../terminal.js";
import { routeFresh } from "./session.js";

function statusRow({ paths, store, config }: Invocation, account: AccountSpec, nowMs: number): StatusAccountRow {
  const local = account.windows.length === 0 ? store.getWindowQuote(account.id, "__health__") : null;
  const maxOverage = accountMaxOverageUsd(account);
  const ledger = maxOverage === null ? null : loadOverageLedger(paths, account.id, nowMs);
  const limit =
    store.getAccountQuotaFile(account.id)?.rate_limit ?? store.getActiveAccountRateLimit(account.id, nowMs);
  const nextProbe =
    limit && limit.retry_at_ms > nowMs ? `; next probe in ${formatRetryCountdown(limit.retry_at_ms, nowMs)}` : "";
  return {
    id: account.id,
    cli: account.cli,
    enabled: account.enabled,
    tags: account.tags,
    included_only: account.included_only,
    max_overage_usd: maxOverage,
    overage_attributed_usd: ledger?.attributed_usd ?? null,
    overage_period: ledger?.period ?? null,
    active_leases: store.getActiveLeases(account.id).length,
    max_concurrency: account.max_concurrency ?? null,
    local_health: local?.status ?? null,
    local_health_error: local?.error_msg ?? null,
    rate_limit_note: limit
      ? `usage probe throttled (HTTP 429) — estimating from prior state${nextProbe}`
      : null,
    tiers: Object.keys(account.models),
    windows: evaluateAccountWindows(account, config.defaults, store, nowMs),
  };
}

function printRouting(res: ReturnType<typeof selectAccount>): void {
  const { chosen, project_scope: scope } = res;
  say(`Routing explanation (tier=${res.requested_tier}, cli=${res.requested_cli ?? "any"}):`);
  if (scope.tags.length > 0) say(`  Project tags: [${scope.tags.join(", ")}] (origin=${scope.origin_id ?? "n/a"})`);
  const picked = chosen
    ? `${chosen.account_id} (${chosen.cli}, role=${chosen.role}, score=${chosen.score.toFixed(4)})`
    : "NONE";
  say(`  Selected: ${picked}\n`);
  for (const c of res.candidates) {
    const who = `${c.account_id.padEnd(20)} cli=${c.cli.padEnd(8)} role=${c.role.padEnd(8)} model=${c.model_spec.model ?? "(CLI default)"}`;
    if (!c.eligible) {
      say(`  [SKIP]     ${who} — ${c.disqualify_reason ?? "ineligible"}`);
      continue;
    }
    const warm = `${c.cache_stickiness_bonus.toFixed(3)} for ~${Math.round(c.warm_cache_tokens / 1000)}k tok`;
    say(
      `  [ELIGIBLE] ${who} score=${c.score.toFixed(4)}${c.cache_stickiness_bonus > 0 ? ` (warm-cache +${warm})` : ""}`,
    );
  }
}

export const TELEMETRY_COMMANDS: Record<string, Command> = {
  status: command({
    summary: "Utilization and leases for every account (alias: list)",
    usage: ["status [--json] [--cached] [--color|--no-color]"],
    options: {
      cached: flag("Show stored readings; do not query providers"),
      color: flag(),
      "no-color": flag(),
      ...JSON_FLAG,
    },
    examples: ["status", "status --cached --json"],
    async run(invocation) {
      const { paths, config, store, values } = invocation;
      const nowMs = Date.now();
      store.reapDeadLeases(nowMs);
      if (!values.cached) await probeAndRecordAccounts(config, store, paths);
      const rows = config.accounts.map((account) => statusRow(invocation, account, nowMs));
      if (values.json) return sayJson({ accounts: rows });
      process.stdout.write(
        renderStatusReport(rows, {
          color: supportsColor({ colorFlag: values.color, noColorFlag: values["no-color"] }),
          columns: process.stdout.columns,
          maxProbeStalenessSec: config.defaults.max_probe_staleness_sec,
        }),
      );
    },
  }),

  probe: command({
    summary: "Query live quotas now",
    usage: ["probe [<account>] [--force] [--debug] [--json]"],
    options: {
      force: flag("Query even while cooling down after an HTTP 429"),
      debug: flag("Include raw provider responses"),
      ...JSON_FLAG,
    },
    examples: ["probe", "probe claude:work --debug"],
    positionals: true,
    async run({ paths, config, store, values, positionals }) {
      const only = positionals[0] ? requireAccount(config.accounts, positionals[0]).id : undefined;
      const { results, discoveryNotes } = await probeAndRecordAccounts(config, store, paths, only, {
        force: values.force,
      });
      if (values.json) {
        return sayJson({
          results: values.debug ? results : results.map(({ debug_payload: _debug, ...rest }) => rest),
          discovery_notes: discoveryNotes,
        });
      }
      if (results.length === 0) {
        return say(`No accounts registered yet. Run "hungry-agents login <cli> [name]" first.`);
      }
      for (const found of discoveryNotes) say(`[AUTO-DISCOVERED] ${found}`);
      for (const r of results) {
        const badge = r.ok ? "OK" : r.status.toUpperCase();
        say(`[${badge}] ${r.account_id} (${r.latency_ms}ms)${r.error_msg ? ` — ${r.error_msg}` : ""}`);
        for (const w of r.readings) {
          if (w.window_id === "__health__") continue;
          const resets = w.resets_at_ms ? `resets ${new Date(w.resets_at_ms).toISOString()}` : "unstarted / rolling";
          say(`    window ${w.window_id.padEnd(14)} used=${pct(w.utilization).padStart(6)}  (${resets})`);
        }
        if (values.debug && r.debug_payload !== undefined) say(`    debug: ${JSON.stringify(r.debug_payload)}`);
      }
    },
  }),

  "set-quota": command({
    summary: "Record a quota reading by hand",
    usage: ["set-quota <account> <window-id> <used-pct> [--resets-in <5h|7d>]"],
    options: {
      "resets-in": option("<duration>", "Default: the window's length"),
      "resets-in-hours": option("<n>", "Older name for --resets-in"),
    },
    examples: ["set-quota claude:work 5h 80% --resets-in 2h"],
    positionals: true,
    run({ config, store, values, required }) {
      const [query, windowId, used] = [required(0), required(1), required(2)];
      const account = requireAccount(config.accounts, query);
      const window = account.windows.find((w) => w.id === windowId);
      if (!window) {
        const known = account.windows.map((w) => w.id).join(", ");
        throw new Error(`Window "${windowId}" not found on "${account.id}" (available: ${known})`);
      }
      const utilization = parseFlexibleFraction(used, "used-pct");
      const resetsIn = values["resets-in"] ?? values["resets-in-hours"];
      const hours = resetsIn ? parseDurationHours(resetsIn, "--resets-in") : window.duration_hours;
      const nowMs = Date.now();
      store.recordSnapshot({
        account_id: account.id,
        window_id: windowId,
        probed_at_ms: nowMs,
        utilization,
        resets_at_ms: nowMs + hours * 3600 * 1000,
        raw_used: Number((utilization * 100).toFixed(2)),
        raw_limit: 100,
        status: "ok",
        latency_ms: 0,
      });
      say(`Recorded ${account.id}/${windowId} = ${pct(utilization)} (resets in ${formatHours(hours)}).`);
    },
  }),

  daemon: command({
    summary: "Probe quotas in the background",
    usage: ["daemon [--once]"],
    options: { once: flag("Probe once and exit") },
    examples: ["daemon --once"],
    async run({ paths, values }) {
      let probing = false;
      const tick = async (): Promise<number> => {
        const config = loadConfig(paths);
        if (!probing) {
          probing = true;
          try {
            const store = new FsStateStore(paths);
            store.reapDeadLeases();
            await probeAndRecordAccounts(config, store, paths);
          } finally {
            probing = false;
          }
        }
        return config.defaults.probe_interval_sec;
      };
      const intervalSec = await tick();
      if (values.once) return;
      say(`[hungry-agents] Background poller active (interval=${intervalSec}s).`);
      setInterval(() => {
        tick().catch((err) => note(`Poller error: ${err instanceof Error ? err.message : String(err)}`));
      }, intervalSec * 1000);
    },
  }),

  explain: command({
    summary: "Show why each account would or would not be picked",
    usage: ["explain [--tier <t>] [--cli <c>] [--json]"],
    options: { ...ROUTING_OPTIONS, ...JSON_FLAG },
    examples: ["explain --tier high", "explain --cli claude --json"],
    async run(invocation) {
      const res = await routeFresh(invocation);
      emitScopeWarning((line) => process.stderr.write(line), res.scope_warning);
      if (!invocation.values.json) return printRouting(res);
      sayJson(res);
      if (!res.chosen) process.exitCode = 1;
    },
  }),

  pick: command({
    summary: "Print the best account as JSON",
    usage: ["pick [--tier <t>] [--cli <c>]"],
    options: { ...ROUTING_OPTIONS, json: flag("Print JSON (always on)") },
    examples: ["pick --tier low"],
    async run(invocation) {
      const res = await routeFresh(invocation);
      emitScopeWarning((line) => process.stderr.write(line), res.scope_warning);
      sayJson(res);
      if (!res.chosen) process.exitCode = 1;
    },
  }),
};
