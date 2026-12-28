import { readFileSync } from "node:fs";
import type { HungryPaths } from "../paths.js";
import fallbackJson from "./fallback.json" with { type: "json" };
import type { MtokRates, PricingCacheFile, TokenUsageSlice } from "./types.js";

const fallback = fallbackJson as unknown as {
  prefixes: [prefix: string, ...MtokRates][];
  unknown_default: MtokRates;
};

/** Null when the cache is missing or not one we can read. */
export function readPricingCache(paths: HungryPaths): PricingCacheFile | null {
  try {
    const cache = JSON.parse(readFileSync(paths.pricingCacheFile, "utf8")) as PricingCacheFile;
    return cache.version === 1 && cache.prefixes ? cache : null;
  } catch {
    return null;
  }
}

const CATALOG_TTL_MS = 5_000;
let catalog: { rates: [prefix: string, MtokRates][]; loadedAt: number } | null = null;

/** Bundled rates overlaid with the refreshed ones, longest prefix first. */
function loadRates(paths: HungryPaths): [string, MtokRates][] {
  if (catalog && Date.now() - catalog.loadedAt < CATALOG_TTL_MS) return catalog.rates;
  const byPrefix = new Map<string, MtokRates>();
  for (const [prefix, ...rates] of fallback.prefixes) byPrefix.set(prefix.toLowerCase(), rates);
  for (const [prefix, rates] of Object.entries(readPricingCache(paths)?.prefixes ?? {})) {
    byPrefix.set(prefix.toLowerCase(), rates);
  }
  const rates = [...byPrefix].sort(([a], [b]) => b.length - a.length);
  catalog = { rates, loadedAt: Date.now() };
  return rates;
}

export function invalidatePricingCatalogCache(): void {
  catalog = null;
}

export function priceForModel(modelId: string, paths: HungryPaths): MtokRates {
  const id = modelId.replace(/\[.*\]$/, "").trim().toLowerCase();
  return loadRates(paths).find(([prefix]) => id.startsWith(prefix))?.[1] ?? fallback.unknown_default;
}

export function costUsdForUsage(modelId: string, usage: TokenUsageSlice, paths: HungryPaths): number {
  const [input, output, cacheWrite, cacheRead] = priceForModel(modelId, paths);
  return (
    (usage.input * input +
      usage.output * output +
      usage.cache_write * cacheWrite +
      usage.cache_read * cacheRead) /
    1e6
  );
}
