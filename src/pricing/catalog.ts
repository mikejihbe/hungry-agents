import { existsSync, readFileSync } from "node:fs";
import { HungryPaths } from "../paths.js";
import {
  ModelPriceRates,
  MtokRates,
  PricingCacheFile,
  TokenUsageSlice,
} from "./types.js";
import fallbackJson from "./fallback.json" with { type: "json" };

type FallbackRow = [string, ...MtokRates];

interface PricingFallbackFile {
  prefixes: FallbackRow[];
  unknown_default: MtokRates;
}

const fallbackTable = fallbackJson as unknown as PricingFallbackFile;

function rowToRates(
  rates: MtokRates,
  prefix: string | null,
  source: ModelPriceRates["source"],
): ModelPriceRates {
  const [input_mtok, output_mtok, cache_write_mtok, cache_read_mtok] = rates;
  return {
    input_mtok,
    output_mtok,
    cache_write_mtok,
    cache_read_mtok,
    matched_prefix: prefix,
    source,
  };
}

function normalizeModelId(modelId: string): string {
  return String(modelId ?? "")
    .replace(/\[.*\]$/, "")
    .trim()
    .toLowerCase();
}

/** Accepts either the fallback table's rows or the cache file's record form. */
function buildPrefixMap(
  rows: FallbackRow[] | Record<string, MtokRates>,
): Map<string, MtokRates> {
  const map = new Map<string, MtokRates>();
  if (Array.isArray(rows)) {
    for (const [prefix, input, output, cacheWrite, cacheRead] of rows) {
      map.set(prefix.toLowerCase(), [input, output, cacheWrite, cacheRead]);
    }
  } else {
    for (const [prefix, rates] of Object.entries(rows)) {
      map.set(prefix.toLowerCase(), rates);
    }
  }
  return map;
}

interface LoadedCatalog {
  prefixes: Map<string, MtokRates>;
  cacheOnlyPrefixes: Set<string>;
  sortedPrefixes: string[];
}

let cachedRuntime: LoadedCatalog | null = null;
let cachedRuntimeLoadedAt = 0;

function loadCatalog(paths: HungryPaths): LoadedCatalog {
  const now = Date.now();
  if (cachedRuntime && now - cachedRuntimeLoadedAt < 5_000) {
    return cachedRuntime;
  }

  const prefixes = buildPrefixMap(fallbackTable.prefixes);
  const cacheOnlyPrefixes = new Set<string>();

  if (existsSync(paths.pricingCacheFile)) {
    try {
      const parsed = JSON.parse(
        readFileSync(paths.pricingCacheFile, "utf8"),
      ) as PricingCacheFile;
      if (parsed.version === 1 && parsed.prefixes) {
        const fromCache = buildPrefixMap(parsed.prefixes);
        for (const [k, v] of fromCache) {
          prefixes.set(k, v);
          cacheOnlyPrefixes.add(k);
        }
      }
    } catch {
      /* ignore corrupt cache */
    }
  }

  const sortedPrefixes = [...prefixes.keys()].sort(
    (a, b) => b.length - a.length,
  );
  cachedRuntime = { prefixes, cacheOnlyPrefixes, sortedPrefixes };
  cachedRuntimeLoadedAt = now;
  return cachedRuntime;
}

export function invalidatePricingCatalogCache(): void {
  cachedRuntime = null;
  cachedRuntimeLoadedAt = 0;
}

export function priceForModel(
  modelId: string,
  paths: HungryPaths,
): ModelPriceRates {
  const id = normalizeModelId(modelId);
  const { prefixes, cacheOnlyPrefixes, sortedPrefixes } = loadCatalog(paths);
  for (const prefix of sortedPrefixes) {
    if (id.startsWith(prefix)) {
      const source: ModelPriceRates["source"] = cacheOnlyPrefixes.has(prefix)
        ? "cache"
        : "fallback";
      return rowToRates(prefixes.get(prefix)!, prefix, source);
    }
  }
  return rowToRates(fallbackTable.unknown_default, null, "unknown_default");
}

export function costUsdForUsage(
  modelId: string,
  usage: TokenUsageSlice,
  paths: HungryPaths,
): number {
  const p = priceForModel(modelId, paths);
  return (
    (usage.input / 1e6) * p.input_mtok +
    (usage.output / 1e6) * p.output_mtok +
    (usage.cache_write / 1e6) * p.cache_write_mtok +
    (usage.cache_read / 1e6) * p.cache_read_mtok
  );
}