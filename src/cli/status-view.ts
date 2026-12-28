import type { ProbeStatus, WindowEvaluation } from "../types.js";
import {
  createStyler,
  formatAge,
  formatHours,
  padEndVisible,
  padStartVisible,
  pct,
  renderCalloutLine,
  renderCommandHeader,
  renderQuotaBar,
  type Styler,
  styleSeverityBadge,
  type UiSeverity,
  visibleLength,
} from "./terminal.js";

export interface StatusAccountRow {
  id: string;
  cli: string;
  enabled: boolean;
  tags?: string[];
  included_only: boolean;
  max_overage_usd: number | null;
  overage_attributed_usd: number | null;
  overage_period: string | null;
  active_leases: number;
  max_concurrency: number | null;
  local_health: ProbeStatus | null;
  local_health_error?: string | null;
  rate_limit_note?: string | null;
  tiers: string[];
  windows: WindowEvaluation[];
}

interface RenderStatusOptions {
  color?: boolean;
  columns?: number;
  maxProbeStalenessSec?: number;
}

/** Every state an account can be in; the held ones are listed in the order the header counts them. */
const HEALTH = {
  ready: { icon: "●", label: "READY", severity: "ok" },
  disabled: { icon: "○", label: "OFF", severity: "muted" },
  auth: { icon: "✖", label: "AUTH", severity: "error" },
  error: { icon: "✖", label: "ERROR", severity: "error" },
  "rate-limited": { icon: "▲", label: "RATE-LIM", severity: "warn" },
  stale: { icon: "◌", label: "STALE", severity: "warn" },
  capped: { icon: "■", label: "CAPPED", severity: "warn" },
  partial: { icon: "◐", label: "PARTIAL", severity: "warn" },
  unprobed: { icon: "○", label: "UNPROBED", severity: "muted" },
} as const satisfies Record<string, { icon: string; label: string; severity: UiSeverity }>;
type Health = keyof typeof HEALTH;
const HELD = (Object.keys(HEALTH) as Health[]).filter((h) => h !== "ready" && h !== "disabled");
const BADGE_WIDTH = Math.max(...Object.values(HEALTH).map((h) => h.label.length));

const DAY_SEC = 86_400;

const probeFailed = (w: WindowEvaluation) => ["auth_err", "parse_err", "unreachable"].includes(w.probe_status);
/** A rate-limited probe still leaves the last reading to go by. */
const hasReading = (w: WindowEvaluation) => w.probe_status === "ok" || w.probe_status === "rate_limited";
const atCap = (w: WindowEvaluation) => w.effective_utilization >= w.hard_limit;

function isStale(w: WindowEvaluation, row: StatusAccountRow, maxAgeSec: number): boolean {
  return row.included_only && w.probe_status === "ok" && w.probe_age_sec !== null && w.probe_age_sec > maxAgeSec;
}

function accountHealth(row: StatusAccountRow, maxAgeSec: number): Health {
  if (!row.enabled) return "disabled";
  if (row.windows.length === 0) {
    if (row.local_health === "ok") return "ready";
    return row.local_health === null ? "unprobed" : "error";
  }
  const held = row.windows.filter((w) => !w.eligible);
  if (held.length === 0) return "ready";
  if (held.length < row.windows.length) return "partial";
  if (held.some((w) => w.probe_status === "auth_err")) return "auth";
  if (held.some((w) => w.probe_status === "rate_limited")) return "rate-limited";
  if (held.some(probeFailed)) return "error";
  if (held.some((w) => w.probe_status === "missing")) return "unprobed";
  return held.some((w) => isStale(w, row, maxAgeSec)) ? "stale" : "capped";
}

function windowSeverity(w: WindowEvaluation): UiSeverity {
  if (probeFailed(w)) return "error";
  if (w.probe_status === "missing") return "muted";
  if (w.eligible) return "ok";
  const onlyRateLimited =
    w.probe_status === "rate_limited" && w.disqualify_reason?.startsWith("probe rate-limited");
  return atCap(w) && !onlyRateLimited ? "error" : "warn";
}

function windowDot(w: WindowEvaluation, stale: boolean, s: Styler): string {
  if (w.eligible) return s.brightGreen("●");
  if (probeFailed(w)) return s.brightRed("✖");
  if (w.probe_status === "missing") return s.dim("○");
  if (stale) return s.brightYellow("◌");
  return atCap(w) ? s.brightRed("■") : s.brightYellow("■");
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const trimmed = (value: number, digits: number) => value.toFixed(digits).replace(/\.0+$/, "");
const wholePct = (fraction: number) => `${trimmed(fraction * 100, 1)}%`;
const usd = (amount: number) => `$${trimmed(amount, 2)}`;

function limitsText(w: WindowEvaluation): string {
  const cap = `cap ${wholePct(w.hard_limit)}`;
  return w.corridor_ceiling < w.hard_limit - 0.005 ? `pace ${wholePct(w.corridor_ceiling)} · ${cap}` : cap;
}

function summaryParts(rows: StatusAccountRow[], healths: Health[], s: Styler): string[] {
  const count = (health: Health) => healths.filter((h) => h === health).length;
  const styles = { ok: s.brightGreen, error: s.boldBrightRed, warn: s.brightYellow, muted: s.dim };
  const held = HELD.filter((h) => count(h) > 0);
  const heldCount = held.reduce((sum, h) => sum + count(h), 0);
  const breakdown = held.map((h) => styles[HEALTH[h].severity](`${count(h)} ${h}`)).join(s.dim(", "));
  const heldStyle = held.some((h) => HEALTH[h].severity === "error") ? s.brightRed : s.yellow;
  const leases = rows.reduce((sum, row) => sum + row.active_leases, 0);
  return [
    (count("ready") ? s.boldBrightGreen : s.dim)(`${count("ready")} ready`),
    ...(heldCount ? [`${heldStyle(`${heldCount} held`)} ${s.dim("(")}${breakdown}${s.dim(")")}`] : []),
    ...(count("disabled") ? [s.dim(`${count("disabled")} off`)] : []),
    (leases ? s.boldCyan : s.dim)(plural(leases, "active lease")),
  ];
}

function accountDetails(row: StatusAccountRow, s: Styler): string {
  const parts = [
    row.windows.length === 0 ? s.dim("local") : row.included_only ? s.cyan("included-only") : s.dim("soft-cap"),
  ];
  if (row.max_overage_usd !== null) {
    const used = row.overage_attributed_usd ?? 0;
    const style = used >= row.max_overage_usd ? s.red : used > 0 ? s.yellow : s.dim;
    parts.push(style(`overflow ${usd(used)}/${usd(row.max_overage_usd)}`));
  }
  if (row.active_leases > 0) {
    parts.push(
      s.boldCyan(
        row.max_concurrency !== null
          ? `${row.active_leases}/${row.max_concurrency} leases`
          : plural(row.active_leases, "lease"),
      ),
    );
  } else if (row.max_concurrency !== null) {
    parts.push(s.dim(`0/${row.max_concurrency} slots`));
  }
  if (row.tags?.length) parts.push(s.magenta(row.tags.map((tag) => `#${tag}`).join(" ")));
  if (row.tiers.length) parts.push(s.dim(row.tiers.map((tier) => (tier === "medium" ? "med" : tier)).join("/")));
  return parts.join(s.dim(" · "));
}

function localSlotLine(row: StatusAccountRow, nameWidth: number, s: Styler): string {
  const line = (dot: string, state: string) => `  ${dot} ${padEndVisible(s.dim("local-slot"), nameWidth)}  ${state}`;
  if (row.local_health === "ok") return line(s.brightGreen("●"), s.brightGreen("healthy"));
  if (row.local_health === null) return line(s.dim("○"), s.dim('unprobed — run "hungry-agents probe"'));
  const error = row.local_health_error ? `: ${row.local_health_error}` : "";
  return line(s.brightRed("✖"), s.brightRed(`${row.local_health}${error}`));
}

function utilizationText(w: WindowEvaluation, s: Styler): string {
  if (!hasReading(w)) return padStartVisible((windowSeverity(w) === "error" ? s.dimRed : s.dim)("  —  "), 6);
  const used = pct(w.effective_utilization);
  const styled = atCap(w) ? s.brightRed(used) : w.eligible ? used : s.brightYellow(used);
  const estimate = w.optimistic_delta > 0.0005 ? s.cyan(` (+${pct(w.optimistic_delta)})`) : "";
  return padStartVisible(styled, 6) + estimate;
}

/** Why windows are held, saying each reason once however many windows share it. */
function heldReasons(windows: WindowEvaluation[], s: Styler): string[] {
  const held = windows.filter((w) => !w.eligible && w.disqualify_reason);
  return [...Map.groupBy(held, (w) => w.disqualify_reason!)].map(([reason, group]) => {
    const severities = group.map(windowSeverity);
    const worst = (["error", "warn", "muted"] as const).find((severity) => severities.includes(severity)) ?? "ok";
    const names = group.length === windows.length ? "" : `${group.map((w) => w.window_id).join(", ")}: `;
    return renderCalloutLine(`${names}${reason}`, worst, s);
  });
}

export function renderStatusReport(rows: StatusAccountRow[], options: RenderStatusOptions = {}): string {
  if (rows.length === 0) {
    return (
      `No accounts configured yet.\n` +
      `Add your first account with: hungry-agents login <claude|grok|agy|cursor|opencode> [name]\n`
    );
  }
  const s = createStyler(options.color ?? false);
  const maxAgeSec = options.maxProbeStalenessSec ?? 1800;
  const columns = Math.max(60, Math.min(options.columns ?? 100, 108));
  const healths = rows.map((row) => accountHealth(row, maxAgeSec));
  const accountName = (row: StatusAccountRow) => (row.id.startsWith(`${row.cli}:`) ? row.id : `${row.id} [${row.cli}]`);

  const windows = rows.flatMap((row) => row.windows);
  const widest = (least: number, texts: string[]) => Math.max(least, ...texts.map(visibleLength));
  const accountWidth = widest(16, rows.map(accountName));
  const windowWidth = widest(13, windows.map((w) => w.window_id));
  const usedWidth = widest(6, windows.map((w) => utilizationText(w, s)));
  const limitsWidth = widest(8, windows.map(limitsText));

  const windowLine = (w: WindowEvaluation, row: StatusAccountRow): string => {
    const severity = windowSeverity(w);
    const stale = isStale(w, row, maxAgeSec);
    const nameStyle = !row.enabled ? s.dim : severity === "error" && !hasReading(w) ? s.red : String;
    const bar = renderQuotaBar({
      probedUtilization: w.probed_utilization,
      optimisticDelta: w.optimistic_delta,
      corridorCeiling: w.corridor_ceiling,
      hardLimit: w.hard_limit,
      probeOk: hasReading(w),
      probeSeverity: severity,
      eligible: w.eligible,
      width: columns < 82 ? 14 : 20,
      styler: s,
    });
    const cells = [
      `${windowDot(w, stale, s)} ${padEndVisible(nameStyle(w.window_id), windowWidth)}`,
      bar,
      padEndVisible(utilizationText(w, s), usedWidth),
      padEndVisible(s.dim(limitsText(w)), limitsWidth),
      s.dim(`resets ${formatHours(w.remaining_hours).padStart(5)}`),
      (stale || (w.probe_age_sec ?? 0) > DAY_SEC ? s.brightYellow : s.dim)(formatAge(w.probe_age_sec)),
    ];
    return `  ${cells.join("  ")}`;
  };

  const lines = renderCommandHeader({
    command: "status",
    summaryParts: summaryParts(rows, healths, s),
    ruleWidth: Math.min(columns, 92),
    styler: s,
  });
  rows.forEach((row, i) => {
    const { icon, label, severity } = HEALTH[healths[i]!];
    const badge = styleSeverityBadge(icon, label, severity, s);
    const nameStyle = !row.enabled ? s.dim : severity === "error" ? s.boldBrightRed : s.bold;
    lines.push(
      "",
      `${badge.icon} ${padEndVisible(nameStyle(accountName(row)), accountWidth)}  ` +
        `${padEndVisible(badge.label, BADGE_WIDTH)}  ${accountDetails(row, s)}`,
    );
    if (row.windows.length === 0) {
      lines.push(localSlotLine(row, windowWidth, s));
      return;
    }
    lines.push(...row.windows.map((w) => windowLine(w, row)), ...heldReasons(row.windows, s));
    if (row.rate_limit_note) lines.push(renderCalloutLine(row.rate_limit_note, "muted", s));
  });
  return lines.join("\n") + "\n";
}
