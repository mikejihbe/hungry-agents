import { ProbeStatus, WindowEvaluation } from "../types.js";
import { formatHours, pct } from "./help.js";
import {
  createStyler,
  formatAge,
  padEndVisible,
  padStartVisible,
  renderCalloutLine,
  renderCommandHeader,
  renderQuotaBar,
  Styler,
  styleSeverityBadge,
  UiSeverity,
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

export interface RenderStatusOptions {
  color?: boolean;
  columns?: number;
  maxProbeStalenessSec?: number;
}

type AccountHealthKind =
  | "ready"
  | "partial"
  | "auth"
  | "rate_limited"
  | "error"
  | "stale"
  | "capped"
  | "unprobed"
  | "disabled";

interface AccountHealth {
  kind: AccountHealthKind;
  icon: string;
  label: string;
}

function isStaleWindow(
  w: WindowEvaluation,
  includedOnly: boolean,
  maxStalenessSec: number,
): boolean {
  return (
    includedOnly &&
    w.probe_status === "ok" &&
    w.probe_age_sec !== null &&
    w.probe_age_sec > maxStalenessSec
  );
}

function classifyAccountHealth(
  row: StatusAccountRow,
  maxStalenessSec: number,
): AccountHealth {
  if (!row.enabled) {
    return { kind: "disabled", icon: "○", label: "OFF" };
  }

  if (row.windows.length === 0) {
    if (row.local_health === "ok") {
      return { kind: "ready", icon: "●", label: "READY" };
    }
    if (row.local_health === null) {
      return { kind: "unprobed", icon: "○", label: "UNPROBED" };
    }
    return { kind: "error", icon: "✖", label: "ERROR" };
  }

  const eligibleCount = row.windows.filter((w) => w.eligible).length;
  if (eligibleCount === row.windows.length) {
    return { kind: "ready", icon: "●", label: "READY" };
  }
  if (eligibleCount > 0) {
    return { kind: "partial", icon: "◐", label: "PARTIAL" };
  }

  const held = row.windows.filter((w) => !w.eligible);
  if (held.some((w) => w.probe_status === "auth_err")) {
    return { kind: "auth", icon: "✖", label: "AUTH" };
  }
  if (held.some((w) => w.probe_status === "rate_limited")) {
    return { kind: "rate_limited", icon: "▲", label: "RATE-LIM" };
  }
  if (
    held.some(
      (w) => w.probe_status === "unreachable" || w.probe_status === "parse_err",
    )
  ) {
    return { kind: "error", icon: "✖", label: "ERROR" };
  }
  if (held.some((w) => w.probe_status === "missing")) {
    return { kind: "unprobed", icon: "○", label: "UNPROBED" };
  }
  if (held.some((w) => isStaleWindow(w, row.included_only, maxStalenessSec))) {
    return { kind: "stale", icon: "◌", label: "STALE" };
  }
  return { kind: "capped", icon: "■", label: "CAPPED" };
}

function healthSeverity(kind: AccountHealthKind): UiSeverity {
  switch (kind) {
    case "ready":
      return "ok";
    case "partial":
    case "rate_limited":
    case "stale":
    case "capped":
      return "warn";
    case "auth":
    case "error":
      return "error";
    case "unprobed":
    case "disabled":
      return "muted";
  }
}

function styleHealthBadge(health: AccountHealth, s: Styler): {
  icon: string;
  label: string;
} {
  return styleSeverityBadge(
    health.icon,
    health.label,
    healthSeverity(health.kind),
    s,
  );
}

function compactTierName(t: string): string {
  return t === "medium" ? "med" : t;
}

function formatPctWhole(frac: number): string {
  const val = frac * 100;
  const rounded = Math.round(val);
  return Math.abs(val - rounded) < 0.05 ? `${rounded}%` : `${val.toFixed(1)}%`;
}

function formatUsdCompact(usd: number): string {
  return Math.abs(usd - Math.round(usd)) < 0.005
    ? `$${Math.round(usd)}`
    : `$${usd.toFixed(2)}`;
}

function formatLimits(w: WindowEvaluation, s: Styler): string {
  const hard = `cap ${formatPctWhole(w.hard_limit)}`;
  if (w.corridor_ceiling < w.hard_limit - 0.005) {
    return s.dim(`pace ${formatPctWhole(w.corridor_ceiling)} · ${hard}`);
  }
  return s.dim(hard);
}

function windowProbeSeverity(w: WindowEvaluation): UiSeverity {
  if (
    w.probe_status === "auth_err" ||
    w.probe_status === "parse_err" ||
    w.probe_status === "unreachable"
  ) {
    return "error";
  }
  if (w.probe_status === "missing") {
    return "muted";
  }
  if (!w.eligible) {
    if (w.probe_status === "rate_limited" && w.disqualify_reason?.startsWith("probe rate-limited")) {
      return "warn";
    }
    return w.effective_utilization >= w.hard_limit ? "error" : "warn";
  }
  return "ok";
}

function windowDot(
  w: WindowEvaluation,
  includedOnly: boolean,
  maxStalenessSec: number,
  s: Styler,
): string {
  if (w.eligible) return s.brightGreen("●");
  if (
    w.probe_status === "auth_err" ||
    w.probe_status === "parse_err" ||
    w.probe_status === "unreachable"
  ) {
    return s.brightRed("✖");
  }
  if (w.probe_status === "missing") return s.dim("○");
  if (isStaleWindow(w, includedOnly, maxStalenessSec)) return s.brightYellow("◌");
  if (w.effective_utilization >= w.hard_limit) return s.brightRed("■");
  return s.brightYellow("■");
}

function buildSummaryHeader(
  rows: StatusAccountRow[],
  healths: AccountHealth[],
  s: Styler,
  ruleWidth: number,
): string[] {
  const counts: Record<AccountHealthKind, number> = {
    ready: 0,
    partial: 0,
    auth: 0,
    rate_limited: 0,
    error: 0,
    stale: 0,
    capped: 0,
    unprobed: 0,
    disabled: 0,
  };
  for (const h of healths) counts[h.kind] += 1;

  const readyCount = counts.ready;
  const heldCount =
    counts.partial +
    counts.auth +
    counts.rate_limited +
    counts.error +
    counts.stale +
    counts.capped +
    counts.unprobed;
  const totalLeases = rows.reduce((acc, r) => acc + r.active_leases, 0);

  const summaryParts: string[] = [];
  if (readyCount > 0) {
    summaryParts.push(s.boldBrightGreen(`${readyCount} ready`));
  } else {
    summaryParts.push(s.dim("0 ready"));
  }

  if (heldCount > 0) {
    const breakdown: string[] = [];
    if (counts.auth > 0) breakdown.push(s.boldBrightRed(`${counts.auth} auth`));
    if (counts.error > 0) breakdown.push(s.boldBrightRed(`${counts.error} error`));
    if (counts.rate_limited > 0) {
      breakdown.push(s.brightYellow(`${counts.rate_limited} rate-limited`));
    }
    if (counts.stale > 0) breakdown.push(s.brightYellow(`${counts.stale} stale`));
    if (counts.capped > 0) breakdown.push(s.brightYellow(`${counts.capped} capped`));
    if (counts.partial > 0) breakdown.push(s.brightYellow(`${counts.partial} partial`));
    if (counts.unprobed > 0) breakdown.push(s.dim(`${counts.unprobed} unprobed`));

    const hasHardProblem = counts.auth > 0 || counts.error > 0;
    const heldLead = hasHardProblem
      ? s.brightRed(`${heldCount} held`)
      : s.yellow(`${heldCount} held`);
    summaryParts.push(
      `${heldLead} ${s.dim("(")}${breakdown.join(s.dim(", "))}${s.dim(")")}`,
    );
  }

  if (counts.disabled > 0) {
    summaryParts.push(s.dim(`${counts.disabled} off`));
  }

  if (totalLeases > 0) {
    summaryParts.push(
      s.boldCyan(`${totalLeases} active ${totalLeases === 1 ? "lease" : "leases"}`),
    );
  } else {
    summaryParts.push(s.dim("0 active leases"));
  }

  return renderCommandHeader({
    command: "status",
    summaryParts,
    ruleWidth,
    styler: s,
  });
}

function buildMetadataLine(row: StatusAccountRow, s: Styler): string {
  const parts: string[] = [];

  if (row.windows.length === 0) {
    parts.push(s.dim("local"));
  } else if (row.included_only) {
    parts.push(s.cyan("included-only"));
  } else {
    parts.push(s.dim("soft-cap"));
  }

  if (row.max_overage_usd !== null) {
    const used = row.overage_attributed_usd ?? 0;
    const cap = row.max_overage_usd;
    const text = `overflow ${formatUsdCompact(used)}/${formatUsdCompact(cap)}`;
    if (used >= cap) {
      parts.push(s.red(text));
    } else if (used > 0) {
      parts.push(s.yellow(text));
    } else {
      parts.push(s.dim(text));
    }
  }

  if (row.active_leases > 0) {
    const text =
      row.max_concurrency !== null
        ? `${row.active_leases}/${row.max_concurrency} leases`
        : `${row.active_leases} ${row.active_leases === 1 ? "lease" : "leases"}`;
    parts.push(s.boldCyan(text));
  } else if (row.max_concurrency !== null) {
    parts.push(s.dim(`0/${row.max_concurrency} slots`));
  }

  if (row.tags && row.tags.length > 0) {
    parts.push(s.magenta(row.tags.map((t) => `#${t}`).join(" ")));
  }

  if (row.tiers.length > 0) {
    parts.push(s.dim(row.tiers.map(compactTierName).join("/")));
  }

  return parts.join(s.dim(" · "));
}

export function renderStatusReport(
  rows: StatusAccountRow[],
  options: RenderStatusOptions = {},
): string {
  if (rows.length === 0) {
    return (
      `No accounts configured yet.\n` +
      `Add your first account with: hungry-agents login <claude|grok|agy|cursor|opencode> [name]\n`
    );
  }

  const s = createStyler(options.color ?? false);
  const maxStalenessSec = options.maxProbeStalenessSec ?? 1800;
  const termCols = Math.max(60, Math.min(options.columns ?? 100, 108));
  const barWidth = termCols < 82 ? 14 : 20;

  const healths = rows.map((r) => classifyAccountHealth(r, maxStalenessSec));

  const maxIdWidth = Math.max(
    16,
    ...rows.map((r) => {
      const displayName = r.id.startsWith(`${r.cli}:`) ? r.id : `${r.id} [${r.cli}]`;
      return displayName.length;
    }),
  );
  const badgeWidth = 8; // fits "UNPROBED" / "RATE-LIM"

  const allWindows = rows.flatMap((r) => r.windows);
  const maxWinWidth = Math.max(
    13,
    ...allWindows.map((w) => w.window_id.length),
  );
  const maxUtilWidth = Math.max(
    6,
    ...allWindows.map((w) =>
      (w.probe_status === "ok" || w.probe_status === "rate_limited") &&
      w.optimistic_delta > 0.0005
        ? 6 + ` (+${pct(w.optimistic_delta)})`.length
        : 6,
    ),
  );
  const limitsWidth = Math.max(
    8,
    ...allWindows.map((w) => {
      const hard = `cap ${formatPctWhole(w.hard_limit)}`;
      return w.corridor_ceiling < w.hard_limit - 0.005
        ? `pace ${formatPctWhole(w.corridor_ceiling)} · ${hard}`.length
        : hard.length;
    }),
  );

  const lines: string[] = [];
  lines.push(...buildSummaryHeader(rows, healths, s, Math.min(termCols, 92)));

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const health = healths[i]!;
    const badge = styleHealthBadge(health, s);

    lines.push("");

    const displayName = r.id.startsWith(`${r.cli}:`) ? r.id : `${r.id} [${r.cli}]`;
    const styledName = !r.enabled
      ? s.dim(displayName)
      : health.kind === "auth" || health.kind === "error"
        ? s.boldBrightRed(displayName)
        : s.bold(displayName);
    const meta = buildMetadataLine(r, s);
    lines.push(
      `${badge.icon} ${padEndVisible(styledName, maxIdWidth)}  ${padEndVisible(badge.label, badgeWidth)}  ${meta}`,
    );

    if (r.windows.length === 0) {
      if (r.local_health === "ok") {
        lines.push(`  ${s.brightGreen("●")} ${padEndVisible(s.dim("local-slot"), maxWinWidth)}  ${s.brightGreen("healthy")}`);
      } else if (r.local_health === null) {
        lines.push(
          `  ${s.dim("○")} ${padEndVisible(s.dim("local-slot"), maxWinWidth)}  ${s.dim('unprobed — run "hungry-agents probe"')}`,
        );
      } else {
        const errDetail = r.local_health_error ? `: ${r.local_health_error}` : "";
        lines.push(
          `  ${s.brightRed("✖")} ${padEndVisible(s.dim("local-slot"), maxWinWidth)}  ${s.brightRed(`${r.local_health}${errDetail}`)}`,
        );
      }
      continue;
    }

    for (const w of r.windows) {
      const hasEstimate =
        w.probe_status === "ok" || w.probe_status === "rate_limited";
      const severity = windowProbeSeverity(w);
      const dot = windowDot(w, r.included_only, maxStalenessSec, s);
      const winName = !r.enabled
        ? s.dim(w.window_id)
        : !hasEstimate && severity === "error"
          ? s.red(w.window_id)
          : w.window_id;
      const bar = renderQuotaBar({
        probedUtilization: w.probed_utilization,
        optimisticDelta: w.optimistic_delta,
        corridorCeiling: w.corridor_ceiling,
        hardLimit: w.hard_limit,
        probeOk: hasEstimate,
        probeSeverity: severity,
        eligible: w.eligible,
        width: barWidth,
        styler: s,
      });

      const utilText = hasEstimate
        ? (() => {
            const base = pct(w.effective_utilization);
            if (w.effective_utilization >= w.hard_limit) return s.brightRed(base);
            if (!w.eligible) return s.brightYellow(base);
            return base;
          })()
        : severity === "error"
          ? s.dimRed("  —  ")
          : s.dim("  —  ");

      const deltaSuffix =
        hasEstimate && w.optimistic_delta > 0.0005
          ? s.cyan(` (+${pct(w.optimistic_delta)})`)
          : "";
      const utilCell = padEndVisible(
        `${padStartVisible(utilText, 6)}${deltaSuffix}`,
        maxUtilWidth,
      );

      const limitsText = formatLimits(w, s);
      const resetsText = s.dim(`resets ${formatHours(w.remaining_hours).padStart(5)}`);

      const ageRaw = formatAge(w.probe_age_sec);
      const isOld =
        w.probe_age_sec !== null &&
        (isStaleWindow(w, r.included_only, maxStalenessSec) ||
          w.probe_age_sec > 86400);
      const ageText =
        w.probe_age_sec === null
          ? s.dim(ageRaw)
          : isOld
            ? s.brightYellow(ageRaw)
            : s.dim(ageRaw);

      lines.push(
        `  ${dot} ${padEndVisible(winName, maxWinWidth)}  ${bar}  ${utilCell}  ${padEndVisible(limitsText, limitsWidth)}  ${resetsText}  ${ageText}`,
      );
    }

    // Group identical disqualify reasons under the account instead of repeating
    // the same error for every window (e.g. 5h + 7d both failing HTTP 401).
    const reasonGroups = new Map<
      string,
      { winIds: string[]; severity: UiSeverity }
    >();
    const rank: Record<UiSeverity, number> = {
      ok: 0,
      muted: 1,
      warn: 2,
      error: 3,
    };
    for (const w of r.windows) {
      if (!w.eligible && w.disqualify_reason) {
        const sev = windowProbeSeverity(w);
        const existing = reasonGroups.get(w.disqualify_reason);
        if (existing) {
          existing.winIds.push(w.window_id);
          if (rank[sev] > rank[existing.severity]) {
            existing.severity = sev;
          }
        } else {
          reasonGroups.set(w.disqualify_reason, {
            winIds: [w.window_id],
            severity: sev,
          });
        }
      }
    }

    if (reasonGroups.size === 1) {
      const firstEntry = reasonGroups.entries().next().value;
      if (firstEntry) {
        const [reason, group] = firstEntry;
        const allWindowsHeld = group.winIds.length === r.windows.length;
        const prefix = allWindowsHeld ? "" : `${group.winIds.join(", ")}: `;
        lines.push(renderCalloutLine(`${prefix}${reason}`, group.severity, s));
      }
    } else if (reasonGroups.size > 1) {
      for (const [reason, group] of reasonGroups) {
        lines.push(
          renderCalloutLine(
            `${group.winIds.join(", ")}: ${reason}`,
            group.severity,
            s,
          ),
        );
      }
    }

    if (r.rate_limit_note) {
      lines.push(renderCalloutLine(r.rate_limit_note, "muted", s));
    }
  }

  return lines.join("\n") + "\n";
}
