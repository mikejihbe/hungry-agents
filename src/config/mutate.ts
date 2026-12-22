import { join } from "node:path";
import type { CollectorRunResult, DiscoveredWindowMeta } from "../collectors/types.js";
import { accountMaxOverageUsd } from "../overage/account.js";
import { HungryPaths, resolveHungryPaths, toSafeFileSlug } from "../paths.js";
import {
  AccountSpec,
  CapabilityTier,
  DefaultsConfig,
  HARNESS_IDS,
  HarnessId,
  ModelTierSpec,
  WindowSpec,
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
  if (frac < 0 || frac > 1) {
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
  const val = Number(m[1]);
  const unit = m[2] ?? "h";
  const hours =
    unit === "m"
      ? val / 60
      : unit === "d"
        ? val * 24
        : unit === "w"
          ? val * 168
          : val;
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

export function buildDefaultModelsForCli(
  cli: HarnessId,
  customModelId?: string,
): Partial<Record<CapabilityTier, ModelTierSpec>> {
  switch (cli) {
    case "claude":
      return {
        max: {
          model: "claude-fable",
          effort: "high",
          role: "primary",
          optimistic_turn_cost: 0.008,
        },
        high: {
          model: "opus",
          effort: "high",
          role: "primary",
          optimistic_turn_cost: 0.004,
        },
        medium: {
          model: "sonnet",
          effort: "medium",
          role: "primary",
          optimistic_turn_cost: 0.0015,
        },
        low: {
          model: "haiku",
          effort: "low",
          role: "overflow",
          optimistic_turn_cost: 0.0005,
        },
      };
    case "grok":
      return {
        max: {
          model: "grok-4.7",
          effort: "high",
          role: "primary",
          optimistic_turn_cost: 0.006,
        },
        high: {
          model: "grok-4.7",
          effort: "medium",
          role: "primary",
          optimistic_turn_cost: 0.003,
        },
        medium: {
          model: "composer-2.5",
          effort: "medium",
          role: "primary",
          optimistic_turn_cost: 0.0015,
        },
        low: {
          model: "composer-2.5",
          effort: "low",
          role: "overflow",
          optimistic_turn_cost: 0.0006,
        },
      };
    case "agy":
      return {
        max: {
          model: "gemini-4-neon-high",
          role: "primary",
          optimistic_turn_cost: 0.006,
        },
        high: {
          model: "gemini-4-carbon-high",
          role: "primary",
          optimistic_turn_cost: 0.003,
        },
        medium: {
          model: "gemini-4-carbon-medium",
          role: "primary",
          optimistic_turn_cost: 0.0015,
        },
        low: {
          model: "gemini-4-hydrogen-low",
          role: "overflow",
          optimistic_turn_cost: 0.0005,
        },
      };
    case "cursor": {
      // Cursor's first-party pool prices Composer 2.5 at a quarter of Grok
      // 4.7 per token (and Composer Fast costs more, not less), so medium/low
      // run Composer and the expensive Grok efforts stay at max/high. All four
      // tiers draw on the auto-bucket pool (`autoPercentUsed`) plus the overall
      // billing cycle; named non-auto models (Claude, GPT, Gemini) draw on the
      // separate `billing-cycle-api` pool — override `--windows` per tier if
      // you map a tier to one of those.
      const firstPartyWindows = ["billing-cycle", "billing-cycle-auto"];
      if (customModelId) {
        // An explicit --model at login overrides the tier defaults, keeping
        // each tier's role/cost profile and first-party window binding.
        return {
          max: {
            model: customModelId,
            role: "primary",
            optimistic_turn_cost: 0.006,
            windows: firstPartyWindows,
          },
          high: {
            model: customModelId,
            role: "primary",
            optimistic_turn_cost: 0.003,
            windows: firstPartyWindows,
          },
          medium: {
            model: customModelId,
            role: "primary",
            optimistic_turn_cost: 0.0015,
            windows: firstPartyWindows,
          },
          low: {
            model: customModelId,
            role: "overflow",
            optimistic_turn_cost: 0.0006,
            windows: firstPartyWindows,
          },
        };
      }
      return {
        max: {
          model: "grok-4.7-xhigh",
          role: "primary",
          optimistic_turn_cost: 0.006,
          windows: firstPartyWindows,
        },
        high: {
          model: "grok-4.7-high",
          role: "primary",
          optimistic_turn_cost: 0.003,
          windows: firstPartyWindows,
        },
        medium: {
          model: "composer-2.5",
          role: "primary",
          optimistic_turn_cost: 0.0015,
          windows: firstPartyWindows,
        },
        low: {
          model: "composer-2.5",
          role: "overflow",
          optimistic_turn_cost: 0.0006,
          windows: firstPartyWindows,
        },
      };
    }
    case "opencode": {
      const m = customModelId ?? "omlx/Qwen3.5-122B-A10B-4bit";
      return {
        medium: { model: m, role: "overflow", optimistic_turn_cost: 0.0 },
        low: { model: m, role: "primary", optimistic_turn_cost: 0.0 },
      };
    }
  }
}

export function buildDefaultAccountSpec(params: {
  cli: HarnessId;
  name?: string;
  includedOnly?: boolean;
  hardLimit?: number;
  baseUrl?: string;
  model?: string;
  maxConcurrency?: number;
  defaults: DefaultsConfig;
  paths?: HungryPaths;
}): AccountSpec {
  const paths = params.paths ?? resolveHungryPaths();
  const id = normalizeAccountId(params.cli, params.name);
  const profileDir = join(paths.profilesDir, toSafeFileSlug(id));
  const includedOnly = params.includedOnly ?? false;
  const hardLimit =
    params.hardLimit ??
    (includedOnly
      ? params.defaults.fuse_watermark
      : Math.min(0.92, params.defaults.fuse_watermark + 0.02));

  if (params.cli === "opencode") {
    return {
      id,
      cli: "opencode",
      enabled: true,
      tags: [],
      included_only: false,
      max_overage_usd: null,
      max_concurrency: params.maxConcurrency ?? 2,
      collector: "local-http",
      collector_options: {
        base_url: params.baseUrl ?? "http://127.0.0.1:11435",
      },
      profile_dir: profileDir,
      env: {},
      extra_args: [],
      windows: [],
      models: buildDefaultModelsForCli("opencode", params.model),
    };
  }

  const defaultWindows: WindowSpec[] =
    params.cli === "claude"
      ? [
          buildDefaultWindowSpec("5h", 5, hardLimit),
          buildDefaultWindowSpec("7d", 168, hardLimit),
        ]
      : params.cli === "grok"
        ? [buildDefaultWindowSpec("7d", 168, hardLimit)]
        : params.cli === "cursor"
          ? [
              // Cursor bills on a ~30-day billing cycle; the collector fills
              // reset times from `GetCurrentPeriodUsage`. The auto/api pools
              // split included usage by model bucket.
              buildDefaultWindowSpec("billing-cycle", 730, hardLimit),
              buildDefaultWindowSpec("billing-cycle-auto", 730, hardLimit),
              buildDefaultWindowSpec("billing-cycle-api", 730, hardLimit),
            ]
          : [
              buildDefaultWindowSpec("gemini-5h", 5, hardLimit),
              buildDefaultWindowSpec("gemini-weekly", 168, hardLimit),
            ];

  const collector =
    params.cli === "claude"
      ? "claude-oauth"
      : params.cli === "grok"
        ? "grok-stdio"
        : params.cli === "cursor"
          ? "cursor-dashboard"
          : "agy-cli";

  return {
    id,
    cli: params.cli,
    enabled: true,
    tags: [],
    included_only: includedOnly,
    max_overage_usd: null,
    max_concurrency: params.maxConcurrency,
    collector,
    collector_options: params.baseUrl ? { base_url: params.baseUrl } : {},
    profile_dir: profileDir,
    env: {},
    extra_args: [],
    windows: defaultWindows,
    models: buildDefaultModelsForCli(params.cli, params.model),
  };
}

/**
 * Feature #1 (inspired by QuotaMax): Automatically discovers reported quota windows
 * (including separate per-model limits like `7d-fable` / `7d-opus` or Antigravity buckets)
 * and auto-enables `included_only` when the provider reports `extra_usage_enabled = true`.
 */
export function applyAutoDiscoveryToAccount(params: {
  account: AccountSpec;
  probeResult: CollectorRunResult;
  defaults: DefaultsConfig;
  explicitOverageFlagPassed?: boolean;
}): { changed: boolean; notes: string[] } {
  const { account, probeResult, defaults } = params;
  let changed = false;
  const notes: string[] = [];

  // 1. Auto-detect extra paid usage billing on OAuth accounts unless caller
  // explicitly set overage mode or already configured a paid-overflow budget.
  if (
    !params.explicitOverageFlagPassed &&
    accountMaxOverageUsd(account) === null &&
    probeResult.extra_usage_enabled === true &&
    !account.included_only
  ) {
    account.included_only = true;
    for (const w of account.windows) {
      if (w.hard_limit > defaults.fuse_watermark) {
        w.hard_limit = defaults.fuse_watermark;
        w.target = Math.min(w.target, w.hard_limit);
      }
    }
    changed = true;
    notes.push(
      `detected extra_usage=enabled -> auto-enabled included_only=true (hard_limit=${Math.round(defaults.fuse_watermark * 100)}%)`,
    );
  }

  // 2. Auto-discover upstream windows if enabled
  if (!defaults.auto_discover_windows || !probeResult.discovered_windows?.length) {
    return { changed, notes };
  }

  const existingById = new Map(account.windows.map((w) => [w.id, w]));
  const baseHardLimit = account.included_only
    ? defaults.fuse_watermark
    : Math.min(0.92, defaults.fuse_watermark + 0.02);

  for (const disc of probeResult.discovered_windows) {
    if (existingById.has(disc.id)) continue;
    // Skip inactive secondary buckets that have never been touched if they belong to a secondary 3p group,
    // EXCEPT primary provider buckets or active model-specific sub-windows (`7d-fable`, `7d-opus`).
    if (!disc.always_register && disc.utilization === 0 && disc.resets_at_ms === null) {
      continue;
    }
    const newWin = buildDefaultWindowSpec(
      disc.id,
      disc.duration_hours,
      baseHardLimit,
    );
    account.windows.push(newWin);
    existingById.set(newWin.id, newWin);
    changed = true;
    notes.push(`discovered window "${disc.id}" (${disc.duration_hours}h)`);

    // Bind model-specific weekly limits automatically to their corresponding tier
    bindModelSpecificWindow(account, disc);
  }

  // For Antigravity: ensure default Gemini tiers bind to gemini-* buckets so 3p-* buckets don't block Gemini runs
  if (account.cli === "agy") {
    const geminiIds = account.windows
      .map((w) => w.id)
      .filter((id) => id.startsWith("gemini-"));
    if (geminiIds.length > 0) {
      for (const tier of ["max", "high", "medium", "low"] as const) {
        const spec = account.models[tier];
        if (
          spec &&
          !spec.windows &&
          (!spec.model || spec.model.startsWith("gemini-"))
        ) {
          spec.windows = [...geminiIds];
          changed = true;
        }
      }
    }
  }

  return { changed, notes };
}

function bindModelSpecificWindow(
  account: AccountSpec,
  disc: DiscoveredWindowMeta,
): void {
  const baseIds = account.windows
    .map((w) => w.id)
    .filter((id) => id === "5h" || id === "7d");

  if (disc.id === "7d-fable" && account.models.max) {
    account.models.max.windows = [...new Set([...baseIds, "7d-fable"])];
  } else if (disc.id === "7d-opus" && account.models.high) {
    account.models.high.windows = [...new Set([...baseIds, "7d-opus"])];
  } else if (disc.id === "7d-sonnet" && account.models.medium) {
    account.models.medium.windows = [...new Set([...baseIds, "7d-sonnet"])];
  }
}
