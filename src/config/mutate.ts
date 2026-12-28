import { join } from "node:path";
import type { CollectorRunResult } from "../collectors/types.js";
import { accountMaxOverageUsd } from "../overage/account.js";
import { type HungryPaths, resolveHungryPaths, toSafeFileSlug } from "../paths.js";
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
function normalizeAccountId(cli: HarnessId, rawName?: string): string {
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

export const OPENCODE_DEFAULT_URL = "http://127.0.0.1:11435";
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

function buildDefaultModelsForCli(
  cli: HarnessId,
  customModelId?: string,
): Partial<Record<CapabilityTier, ModelTierSpec>> {
  if (cli === "opencode") {
    const model = customModelId ?? OPENCODE_DEFAULT_MODEL;
    return {
      medium: { model, role: "overflow", optimistic_turn_cost: 0 },
      low: { model, role: "primary", optimistic_turn_cost: 0 },
    };
  }
  const { models, modelWindows } = HARNESS_DEFAULTS[cli];
  return Object.fromEntries(
    models.map(([tier, turnCost, model, effort]) => {
      const spec: ModelTierSpec = {
        // Only cursor takes a model at login: elsewhere tiers need different ones.
        model: (cli === "cursor" && customModelId) || model,
        ...(effort ? { effort } : {}),
        role: tier === "low" ? "overflow" : "primary",
        optimistic_turn_cost: turnCost,
        ...(modelWindows ? { windows: [...modelWindows] } : {}),
      };
      return [tier, spec];
    }),
  );
}

/** Defaults that login once copied into config.toml, each naming one version. */
const OLD_DEFAULT_MODELS: [HarnessId, CapabilityTier, model: string, effort?: ModelTierSpec["effort"]][] = [
  ["claude", "max", "claude-fable", "high"],
  ["grok", "max", "grok-4.7", "high"],
  ["grok", "high", "grok-4.7", "medium"],
  ["grok", "medium", "composer-2.5", "medium"],
  ["grok", "low", "composer-2.5", "low"],
  ["agy", "max", "gemini-4-neon-high"],
  ["agy", "high", "gemini-4-carbon-high"],
  ["agy", "medium", "gemini-4-carbon-medium"],
  ["agy", "low", "gemini-4-hydrogen-low"],
  ["cursor", "max", "grok-4.7-xhigh"],
  ["cursor", "high", "grok-4.7-high"],
  ["cursor", "medium", "composer-2.5"],
  ["cursor", "low", "composer-2.5"],
];

/** Moves tiers still on an old default to today's. Any other choice stays. */
export function replaceOldDefaultModels(accounts: AccountSpec[]): void {
  for (const { cli, models } of accounts) {
    const defaults = buildDefaultModelsForCli(cli);
    for (const [oldCli, tier, model, effort] of OLD_DEFAULT_MODELS) {
      const spec = models[tier];
      if (oldCli !== cli || spec?.model !== model || spec.effort !== effort) continue;
      const { model: newModel, effort: newEffort, optimistic_turn_cost } = defaults[tier]!;
      Object.assign(spec, { model: newModel, effort: newEffort, optimistic_turn_cost });
    }
  }
}

/** Accounts that may not overflow stop at the rollover limit; the rest may run slightly past it. */
function defaultHardLimit(includedOnly: boolean, { rollover_watermark: rollover }: DefaultsConfig): number {
  return includedOnly ? rollover : Math.min(0.92, rollover + 0.02);
}

export function buildDefaultAccountSpec(params: {
  cli: HarnessId;
  name?: string | undefined;
  includedOnly?: boolean | undefined;
  hardLimit?: number | undefined;
  baseUrl?: string;
  model?: string | undefined;
  maxConcurrency?: number;
  defaults: DefaultsConfig;
  paths?: HungryPaths;
}): AccountSpec {
  const { cli, baseUrl, defaults } = params;
  const id = normalizeAccountId(cli, params.name);
  const includedOnly = cli !== "opencode" && (params.includedOnly ?? false);
  const hardLimit = params.hardLimit ?? defaultHardLimit(includedOnly, defaults);
  const harness: Pick<HarnessDefaults, "collector" | "windows"> =
    cli === "opencode" ? { collector: "local-http", windows: [] } : HARNESS_DEFAULTS[cli];
  const url = baseUrl ?? (cli === "opencode" ? OPENCODE_DEFAULT_URL : undefined);
  return {
    id,
    cli,
    enabled: true,
    tags: [],
    included_only: includedOnly,
    max_overage_usd: null,
    max_concurrency: params.maxConcurrency ?? (cli === "opencode" ? 2 : undefined),
    collector: harness.collector,
    collector_options: url ? { base_url: url } : {},
    profile_dir: join((params.paths ?? resolveHungryPaths()).profilesDir, toSafeFileSlug(id)),
    env: {},
    extra_args: [],
    windows: harness.windows.map(([windowId, hours]) => buildDefaultWindowSpec(windowId, hours, hardLimit)),
    models: buildDefaultModelsForCli(cli, params.model),
  };
}

/** Weekly limits a provider keeps for one model, and the tier that runs it. */
const MODEL_WINDOW_TIERS: Record<string, CapabilityTier> = {
  "7d-fable": "max",
  "7d-opus": "high",
  "7d-sonnet": "medium",
};

/**
 * Adds quota windows the provider reports that the account lacks, and turns on
 * `included_only` when the provider would bill for extra usage.
 */
export function applyAutoDiscoveryToAccount(params: {
  account: AccountSpec;
  probeResult: CollectorRunResult;
  defaults: DefaultsConfig;
  explicitOverageFlagPassed?: boolean | undefined;
}): { changed: boolean; notes: string[] } {
  const { account, probeResult, defaults } = params;
  let changed = false;
  const notes: string[] = [];

  // Leave a chosen overage mode or paid budget alone.
  if (
    !params.explicitOverageFlagPassed &&
    accountMaxOverageUsd(account) === null &&
    probeResult.extra_usage_enabled === true &&
    !account.included_only
  ) {
    const rollover = defaults.rollover_watermark;
    account.included_only = true;
    for (const w of account.windows) {
      if (w.hard_limit > rollover) Object.assign(w, { hard_limit: rollover, target: Math.min(w.target, rollover) });
    }
    changed = true;
    notes.push(
      `detected extra_usage=enabled -> auto-enabled included_only=true (hard_limit=${Math.round(rollover * 100)}%)`,
    );
  }
  if (!defaults.auto_discover_windows || !probeResult.discovered_windows?.length) return { changed, notes };

  const hardLimit = defaultHardLimit(account.included_only, defaults);
  for (const found of probeResult.discovered_windows) {
    if (account.windows.some((w) => w.id === found.id)) continue;
    // A secondary bucket nobody has used yet would only add noise.
    if (!found.always_register && found.utilization === 0 && found.resets_at_ms === null) continue;
    account.windows.push(buildDefaultWindowSpec(found.id, found.duration_hours, hardLimit));
    changed = true;
    notes.push(`discovered window "${found.id}" (${found.duration_hours}h)`);

    const tier = MODEL_WINDOW_TIERS[found.id];
    const spec = tier && account.models[tier];
    if (spec) {
      const shared = account.windows.map((w) => w.id).filter((id) => id === "5h" || id === "7d");
      spec.windows = [...shared, found.id];
    }
  }

  // Keep Antigravity's third-party buckets from blocking Gemini models.
  const geminiIds = account.windows.map((w) => w.id).filter((id) => id.startsWith("gemini-"));
  if (account.cli === "agy" && geminiIds.length > 0) {
    for (const spec of Object.values(account.models)) {
      if (spec.windows || (spec.model && !spec.model.startsWith("gemini-"))) continue;
      spec.windows = [...geminiIds];
      changed = true;
    }
  }
  return { changed, notes };
}
