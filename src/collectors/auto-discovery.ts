import { buildDefaultWindowSpec, defaultHardLimit } from "../config/mutate.js";
import { accountMaxOverageUsd } from "../overage/account.js";
import type { AccountSpec, CapabilityTier, DefaultsConfig } from "../types.js";
import type { CollectorRunResult } from "./types.js";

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
