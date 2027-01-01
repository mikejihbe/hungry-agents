import {
  type AccountSpec,
  type CapabilityTier,
  type CollectorKind,
  type DefaultsConfig,
  HARNESS_IDS,
  type HarnessId,
  type ModelTierSpec,
  type WindowSpec,
} from "../types.js";

/**
 * Normalizes `(cli, rawName)` into `<cli>:<name>` (e.g. `("claude", "work")` -> `"claude:work"`,
 * `("agy", undefined)` -> `"agy:default"`, `("claude", "claude:work")` -> `"claude:work"`).
 */
export function normalizeAccountId(cli: HarnessId, rawName?: string): string {
  const trimmed = (rawName ?? "").trim();
  if (!trimmed) {
    return `${cli}:default`;
  }
  if (trimmed.startsWith(`${cli}:`)) {
    return trimmed;
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
    throw new Error(
      `Account name "${trimmed}" may only contain letters, digits, '.', '_', or '-'`,
    );
  }
  return `${cli}:${trimmed}`;
}

export function resolveAccountLookup(
  accounts: AccountSpec[],
  query: string,
): AccountSpec | undefined {
  const exact = accounts.find((a) => a.id === query);
  if (exact) return exact;
  // Convenience: if user passes bare name like `work` and only one account ends with `:work`, match it;
  // or if user passes `agy` and `agy:default` exists, match it.
  if (HARNESS_IDS.includes(query as HarnessId)) {
    const def = accounts.find((a) => a.id === `${query}:default`);
    if (def) return def;
    const byCli = accounts.filter((a) => a.cli === query);
    if (byCli.length === 1) return byCli[0];
  }
  const suffixMatches = accounts.filter((a) => a.id.endsWith(`:${query}`));
  if (suffixMatches.length === 1) return suffixMatches[0];
  return undefined;
}

/**
 * Accepts human-friendly percentages (`"90%"`, `"90"`, `"0.90"`) and normalizes to `0..1`.
 */
export function parseFlexibleFraction(input: string, flagName: string): number {
  const s = input.trim();
  const hasPct = s.endsWith("%");
  const num = Number(hasPct ? s.slice(0, -1).trim() : s);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid value "${input}" for ${flagName}`);
  }
  const frac = hasPct || num > 1 ? num / 100.0 : num;
  if (frac > 1) {
    throw new Error(`${flagName} must resolve between 0% and 100% (got "${input}")`);
  }
  return Number(frac.toFixed(4));
}

/**
 * Accepts `"5h"`, `"7d"`, `"2w"`, `"30m"`, or plain hours `"168"`.
 */
export function parseDurationHours(input: string, flagName: string): number {
  const s = input.trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(m|h|d|w)?$/.exec(s);
  if (!m) {
    throw new Error(
      `Invalid duration "${input}" for ${flagName} (examples: 5h, 7d, 24h, 168)`,
    );
  }
  const hours = Number(m[1]) * { m: 1 / 60, h: 1, d: 24, w: 168 }[(m[2] ?? "h") as "m" | "h" | "d" | "w"];
  if (hours <= 0) {
    throw new Error(`${flagName} must be > 0`);
  }
  return hours;
}

export function buildDefaultWindowSpec(
  id: string,
  durationHours: number,
  hardLimit: number,
): WindowSpec {
  const isLongPeriod = durationHours > 24;
  return {
    id,
    kind: "rolling",
    duration_hours: durationHours,
    target: Math.min(0.90, hardLimit),
    hard_limit: hardLimit,
    pacing: isLongPeriod ? "corridor" : "none",
    burst_allowance: isLongPeriod ? 0.15 : 0.0,
  };
}

const OPENCODE_DEFAULT_URL = "http://127.0.0.1:11435";
export const OPENCODE_DEFAULT_MODEL = "omlx/Qwen3.5-122B-A10B-4bit";

/** `*` in a model is a version: the newest one the account's CLI lists. See `models.ts`. */
type TierDefaults = [tier: CapabilityTier, turnCost: number, model: string, effort?: ModelTierSpec["effort"]];

interface HarnessDefaults {
  collector: CollectorKind;
  windows: [id: string, durationHours: number][];
  models: TierDefaults[];
  /** Windows every tier draws from, when that is not simply all of them. */
  modelWindows?: string[];
}

const HARNESS_DEFAULTS: Record<Exclude<HarnessId, "opencode">, HarnessDefaults> = {
  claude: {
    collector: "claude-oauth",
    windows: [["5h", 5], ["7d", 168]],
    models: [
      ["max", 0.008, "fable", "high"],
      ["high", 0.004, "opus", "high"],
      ["medium", 0.0015, "sonnet", "medium"],
      ["low", 0.0005, "haiku", "low"],
    ],
  },
  grok: {
    collector: "grok-stdio",
    windows: [["7d", 168]],
    models: [
      ["max", 0.008, "grok-*", "xhigh"],
      ["high", 0.006, "grok-*", "high"],
      ["medium", 0.003, "grok-*", "medium"],
      ["low", 0.0015, "grok-*", "low"],
    ],
  },
  agy: {
    collector: "agy-cli",
    windows: [["gemini-5h", 5], ["gemini-weekly", 168]],
    models: [
      ["max", 0.006, "gemini-*-neon-high"],
      ["high", 0.003, "gemini-*-carbon-high"],
      ["medium", 0.0015, "gemini-*-carbon-medium"],
      ["low", 0.0005, "gemini-*-hydrogen-low"],
    ],
  },
  codex: {
    collector: "codex-app-server",
    windows: [["5h", 5], ["7d", 168]],
    models: [
      ["max", 0.008, "gpt-*-astra", "high"],
      ["high", 0.004, "gpt-*-sol", "high"],
      ["medium", 0.0015, "gpt-*-sol", "medium"],
      ["low", 0.0005, "gpt-*-luna", "low"],
    ],
  },
  cursor: {
    collector: "cursor-dashboard",
    // A ~30-day billing cycle, whose auto and api pools split usage by model.
    windows: [["billing-cycle", 730], ["billing-cycle-auto", 730], ["billing-cycle-api", 730]],
    // Composer costs a quarter of Grok per token here, so it takes the lower tiers.
    models: [
      ["max", 0.006, "grok-*-xhigh"],
      ["high", 0.003, "grok-*-high"],
      ["medium", 0.0015, "composer-*"],
      ["low", 0.0006, "composer-*"],
    ],
    // Claude, GPT and Gemini models draw on billing-cycle-api instead.
    modelWindows: ["billing-cycle", "billing-cycle-auto"],
  },
};

/** A `grok` account billed by Cursor has Cursor's windows, and Cursor's reason to spare Grok. */
const GROK_ON_CURSOR: HarnessDefaults = {
  ...HARNESS_DEFAULTS.cursor,
  models: [
    ["max", 0.006, "grok-*", "xhigh"],
    ["high", 0.003, "grok-*", "high"],
    ["medium", 0.0015, "composer-*"],
    ["low", 0.0006, "composer-*"],
  ],
};

function buildDefaultModelsForCli(cli: HarnessId): AccountSpec["models"] {
  if (cli === "opencode") {
    const model = OPENCODE_DEFAULT_MODEL;
    return {
      medium: { model, role: "overflow", optimistic_turn_cost: 0 },
      low: { model, role: "primary", optimistic_turn_cost: 0 },
    };
  }
  return tierSpecs(HARNESS_DEFAULTS[cli]);
}

function tierSpecs({ models, modelWindows }: HarnessDefaults): AccountSpec["models"] {
  return Object.fromEntries(
    models.map(([tier, turnCost, model, effort]) => {
      const spec: ModelTierSpec = {
        model,
        ...(effort ? { effort } : {}),
        role: tier === "low" ? "overflow" : "primary",
        optimistic_turn_cost: turnCost,
        ...(modelWindows ? { windows: [...modelWindows] } : {}),
      };
      return [tier, spec];
    }),
  );
}

/** Accounts that may not overflow stop at the rollover limit; the rest may run slightly past it. */
export function defaultHardLimit(includedOnly: boolean, { rollover_watermark: rollover }: DefaultsConfig): number {
  return includedOnly ? rollover : Math.min(0.92, rollover + 0.02);
}

export function harnessAccountDefaults(cli: HarnessId, hardLimit: number, collector?: unknown) {
  const onCursor = cli === "grok" && collector === "cursor-dashboard";
  const ownRow = cli === "opencode" ? { collector: "local-http" as const, windows: [] } : HARNESS_DEFAULTS[cli];
  const harness = onCursor ? GROK_ON_CURSOR : ownRow;
  return {
    collector: harness.collector,
    windows: harness.windows.map(([id, hours]) => buildDefaultWindowSpec(id, hours, hardLimit)),
    models: onCursor ? tierSpecs(GROK_ON_CURSOR) : buildDefaultModelsForCli(cli),
    base_url: cli === "opencode" ? OPENCODE_DEFAULT_URL : undefined,
    max_concurrency: cli === "opencode" ? 2 : undefined,
  };
}

/** The windows to save for a hard limit the user chose. */
export function chosenLimit(cli: HarnessId, hardLimit: number | undefined, collector?: string) {
  if (hardLimit === undefined) return undefined;
  return harnessAccountDefaults(cli, hardLimit, collector).windows.map(({ id }) => ({ id, hard_limit: hardLimit }));
}
