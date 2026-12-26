// Zero-dependency ANSI terminal helpers for human-facing CLI views.

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

interface ColorDetectionOptions {
  stream?: { isTTY?: boolean };
  env?: NodeJS.ProcessEnv;
  colorFlag?: boolean;
  noColorFlag?: boolean;
}

export function supportsColor(options: ColorDetectionOptions = {}): boolean {
  if (options.noColorFlag) return false;
  if (options.colorFlag) return true;
  const env = options.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined) {
    const v = env.FORCE_COLOR.trim().toLowerCase();
    if (v === "0" || v === "false") return false;
    return true;
  }
  if (env.CLICOLOR_FORCE !== undefined) {
    const v = env.CLICOLOR_FORCE.trim().toLowerCase();
    if (v !== "" && v !== "0" && v !== "false") return true;
  }
  if (env.TERM === "dumb") return false;
  const stream = options.stream ?? process.stdout;
  return Boolean(stream.isTTY);
}

const STYLES = {
  bold: "1",
  dim: "2",
  red: "31",
  brightRed: "91",
  dimRed: "2;31",
  brightGreen: "92",
  yellow: "33",
  brightYellow: "93",
  dimYellow: "2;33",
  magenta: "35",
  cyan: "36",
  boldBrightRed: "1;91",
  boldBrightGreen: "1;92",
  boldBrightYellow: "1;93",
  boldCyan: "1;36",
} as const;

export type Styler = Record<keyof typeof STYLES, (text: string) => string>;

export function createStyler(enabled: boolean): Styler {
  const styled = Object.entries(STYLES).map(([name, code]) => [
    name,
    (text: string) => (enabled && text ? `\x1b[${code}m${text}\x1b[0m` : text),
  ]);
  return Object.fromEntries(styled) as Styler;
}

export function stripAnsi(s: string): string {
  return s.replace(ANSI_PATTERN, "");
}

export function visibleLength(s: string): number {
  return stripAnsi(s).length;
}

export function padEndVisible(s: string, width: number): string {
  const pad = Math.max(0, width - visibleLength(s));
  return s + " ".repeat(pad);
}

export function padStartVisible(s: string, width: number): string {
  const pad = Math.max(0, width - visibleLength(s));
  return " ".repeat(pad) + s;
}

export function formatHours(hours: number): string {
  if (!Number.isFinite(hours) || hours < 0) return "?";
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  return hours < 48 ? `${hours.toFixed(1)}h` : `${(hours / 24).toFixed(1)}d`;
}

export function pct(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

/** Human-readable elapsed time since a probe (e.g., "36s ago", "4m ago", "17d ago", "never"). */
export function formatAge(ageSec: number | null): string {
  if (ageSec === null || !Number.isFinite(ageSec)) return "never";
  const s = Math.max(0, Math.round(ageSec));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) {
    const h = s / 3600;
    return `${h < 10 ? h.toFixed(1).replace(/\.0$/, "") : Math.round(h)}h ago`;
  }
  const d = s / 86400;
  return `${d < 10 ? d.toFixed(1).replace(/\.0$/, "") : Math.round(d)}d ago`;
}

export type UiSeverity = "ok" | "warn" | "error" | "muted";

function severityStyles(severity: UiSeverity, s: Styler) {
  return {
    ok: { plain: s.brightGreen, strong: s.boldBrightGreen },
    warn: { plain: s.brightYellow, strong: s.boldBrightYellow },
    error: { plain: s.brightRed, strong: s.boldBrightRed },
    muted: { plain: s.dim, strong: s.dim },
  }[severity];
}

/** Styles an icon + badge label pair using the shared CLI severity palette. */
export function styleSeverityBadge(
  icon: string,
  label: string,
  severity: UiSeverity,
  styler: Styler,
): { icon: string; label: string } {
  const { plain, strong } = severityStyles(severity, styler);
  return { icon: plain(icon), label: strong(label) };
}

/** Renders a consistent command header + horizontal rule for CLI views. */
export function renderCommandHeader(params: {
  app?: string;
  command: string;
  summaryParts?: string[];
  ruleWidth: number;
  styler: Styler;
}): string[] {
  const { styler } = params;
  const app = params.app ?? "hungry-agents";
  const summary =
    params.summaryParts && params.summaryParts.length > 0
      ? `   ${params.summaryParts.join(styler.dim(" · "))}`
      : "";
  const headerLine = `${styler.bold(app)} ${styler.dim(params.command)}${summary}`;
  const divider = styler.dim("─".repeat(params.ruleWidth));
  return [headerLine, divider];
}

/**
 * Renders an indented callout line (`↳ ...`) colored by severity.
 * For errors, highlights a short `prefix:` label in bold bright red.
 */
export function renderCalloutLine(text: string, severity: UiSeverity, styler: Styler, indent = "  "): string {
  const { plain, strong } = severityStyles(severity, styler);
  const labelEnd = severity === "error" ? text.slice(0, 32).indexOf(":") + 1 : 0;
  const label = labelEnd > 1 ? text.slice(0, labelEnd) : "";
  return `${indent}${plain("↳")} ${strong(label)}${plain(text.slice(label.length))}`;
}

interface QuotaBarParams {
  probedUtilization: number;
  optimisticDelta: number;
  corridorCeiling: number;
  hardLimit: number;
  probeOk: boolean;
  probeSeverity?: UiSeverity;
  eligible: boolean;
  width?: number;
  styler: Styler;
}

/**
 * Renders a compact Unicode utilization bar with an optional pace-corridor
 * marker (`│`) when the corridor ceiling sits below the hard cap.
 */
export function renderQuotaBar(params: QuotaBarParams): string {
  const width = params.width ?? 20;
  const { styler } = params;

  if (!params.probeOk) {
    const track = "·".repeat(width);
    if (params.probeSeverity === "error") return styler.dimRed(track);
    if (params.probeSeverity === "warn") return styler.dimYellow(track);
    return styler.dim(track);
  }

  const share = (value: number) => Math.max(0, Math.min(1, value));
  const probed = share(params.probedUtilization);
  const effective = share(probed + Math.max(0, params.optimisticDelta));
  const probedCells = Math.round(probed * width);
  const effectiveCells = Math.round(effective * width);
  const markerCell =
    params.corridorCeiling < params.hardLimit - 0.005
      ? Math.max(0, Math.min(width - 1, Math.round(params.corridorCeiling * width)))
      : -1;

  const ceiling = Math.min(params.corridorCeiling, params.hardLimit);
  const nearCeiling = !params.eligible || (ceiling > 0 && effective >= ceiling * 0.8);
  const fill =
    effective >= params.hardLimit ? styler.brightRed : nearCeiling ? styler.brightYellow : styler.brightGreen;

  return Array.from({ length: width }, (_, cell) => {
    if (cell < probedCells) return fill("█");
    if (cell < effectiveCells) return styler.cyan("▓");
    return styler.dim(cell === markerCell ? "│" : "░");
  }).join("");
}
