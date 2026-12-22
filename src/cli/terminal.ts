// Zero-dependency ANSI terminal helpers for human-facing CLI views.

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

export interface ColorDetectionOptions {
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

export interface Styler {
  readonly enabled: boolean;
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  brightRed(s: string): string;
  dimRed(s: string): string;
  green(s: string): string;
  brightGreen(s: string): string;
  yellow(s: string): string;
  brightYellow(s: string): string;
  dimYellow(s: string): string;
  blue(s: string): string;
  magenta(s: string): string;
  cyan(s: string): string;
  gray(s: string): string;
  boldRed(s: string): string;
  boldBrightRed(s: string): string;
  boldGreen(s: string): string;
  boldBrightGreen(s: string): string;
  boldYellow(s: string): string;
  boldBrightYellow(s: string): string;
  boldCyan(s: string): string;
}

function wrap(enabled: boolean, open: string, s: string): string {
  if (!enabled || s.length === 0) return s;
  return `\x1b[${open}m${s}\x1b[0m`;
}

export function createStyler(enabled: boolean): Styler {
  return {
    enabled,
    bold: (s) => wrap(enabled, "1", s),
    dim: (s) => wrap(enabled, "2", s),
    red: (s) => wrap(enabled, "31", s),
    brightRed: (s) => wrap(enabled, "91", s),
    dimRed: (s) => wrap(enabled, "2;31", s),
    green: (s) => wrap(enabled, "32", s),
    brightGreen: (s) => wrap(enabled, "92", s),
    yellow: (s) => wrap(enabled, "33", s),
    brightYellow: (s) => wrap(enabled, "93", s),
    dimYellow: (s) => wrap(enabled, "2;33", s),
    blue: (s) => wrap(enabled, "34", s),
    magenta: (s) => wrap(enabled, "35", s),
    cyan: (s) => wrap(enabled, "36", s),
    gray: (s) => wrap(enabled, "90", s),
    boldRed: (s) => wrap(enabled, "1;31", s),
    boldBrightRed: (s) => wrap(enabled, "1;91", s),
    boldGreen: (s) => wrap(enabled, "1;32", s),
    boldBrightGreen: (s) => wrap(enabled, "1;92", s),
    boldYellow: (s) => wrap(enabled, "1;33", s),
    boldBrightYellow: (s) => wrap(enabled, "1;93", s),
    boldCyan: (s) => wrap(enabled, "1;36", s),
  };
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

/** Styles an icon + badge label pair using the shared CLI severity palette. */
export function styleSeverityBadge(
  icon: string,
  label: string,
  severity: UiSeverity,
  styler: Styler,
): { icon: string; label: string } {
  switch (severity) {
    case "ok":
      return {
        icon: styler.brightGreen(icon),
        label: styler.boldBrightGreen(label),
      };
    case "warn":
      return {
        icon: styler.brightYellow(icon),
        label: styler.boldBrightYellow(label),
      };
    case "error":
      return {
        icon: styler.brightRed(icon),
        label: styler.boldBrightRed(label),
      };
    case "muted":
      return { icon: styler.dim(icon), label: styler.dim(label) };
  }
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
export function renderCalloutLine(
  text: string,
  severity: UiSeverity,
  styler: Styler,
  indent = "  ",
): string {
  if (severity === "error") {
    const colonIdx = text.indexOf(":");
    if (colonIdx > 0 && colonIdx < 32) {
      const head = text.slice(0, colonIdx + 1);
      const tail = text.slice(colonIdx + 1);
      return `${indent}${styler.brightRed("↳")} ${styler.boldBrightRed(head)}${styler.brightRed(tail)}`;
    }
    return `${indent}${styler.brightRed("↳")} ${styler.brightRed(text)}`;
  }
  if (severity === "warn") {
    return `${indent}${styler.brightYellow("↳")} ${styler.brightYellow(text)}`;
  }
  if (severity === "ok") {
    return `${indent}${styler.brightGreen("↳")} ${styler.brightGreen(text)}`;
  }
  return `${indent}${styler.dim("↳")} ${styler.dim(text)}`;
}

export interface QuotaBarParams {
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

  const probed = Math.max(0, Math.min(1, params.probedUtilization));
  const effective = Math.max(0, Math.min(1, probed + Math.max(0, params.optimisticDelta)));
  const probedCells = Math.round(probed * width);
  const effectiveCells = Math.round(effective * width);
  const deltaCells = Math.max(0, effectiveCells - probedCells);

  const hasCorridorMarker = params.corridorCeiling < params.hardLimit - 0.005;
  const corridorIdx = hasCorridorMarker
    ? Math.max(0, Math.min(width - 1, Math.round(params.corridorCeiling * width)))
    : -1;

  const capCeiling = Math.min(params.corridorCeiling, params.hardLimit);
  let fillColor: (s: string) => string;
  if (effective >= params.hardLimit) {
    fillColor = styler.brightRed;
  } else if (!params.eligible || (capCeiling > 0 && effective >= capCeiling * 0.8)) {
    fillColor = styler.brightYellow;
  } else {
    fillColor = styler.brightGreen;
  }

  let out = "";
  for (let i = 0; i < width; i++) {
    if (i < probedCells) {
      out += fillColor("█");
    } else if (i < probedCells + deltaCells) {
      out += styler.cyan("▓");
    } else if (i === corridorIdx) {
      out += styler.dim("│");
    } else {
      out += styler.dim("░");
    }
  }
  return out;
}
