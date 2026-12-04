import { existsSync, readFileSync } from "node:fs";
import { HungryPaths } from "../paths.js";
import { ModelPriceRates, PricingCacheFile, TokenUsageSlice } from "./types.js";
import fallbackJson from "./fallback.json" with { type: "json" };

type Row = [string, number, number, number, number];

interface PricingFallbackFile {
  prefixes: Row[];
  unknown_default: [number, number, number, number];
}

const fallbackTable = fallbackJson as unknown as PricingFallbackFile;

function rowToRates(
  row: [number, number, number, number],
  prefix: string | null,
  source: ModelPriceRates["source"],
): ModelPriceRates {
  return {
    input_mtok: row[0],
    output_mtok: row[1],
    cache_write_mtok: row[2],
    cache_read_mtok: row[3],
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

function buildPrefixMap(
  rows: Row[] | Record<string, [number, number, number, number]>,
): Map<string, [number, number, number, number]> {
  const map = new Map<string, [number, number, number, number]>();
  if (Array.isArray(rows)) {
    for (const [prefix, inP, outP, cwP, crP] of rows) {
      map.set(prefix.toLowerCase(), [inP, outP, cwP, crP]);
    }
  } else {
    for (const [prefix, tuple] of Object.entries(rows)) {
      map.set(prefix.toLowerCase(), tuple);
    }
  }
  return map;
}

interface LoadedCatalog {
  prefixes: Map<string, [number, number, number, number]>;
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
      const row = prefixes.get(prefix)!;
      const source: ModelPriceRates["source"] = cacheOnlyPrefixes.has(prefix)
        ? "cache"
        : "fallback";
      return rowToRates(row, prefix, source);
    }
  }
  const unk = fallbackTable.unknown_default;
  return rowToRates(unk, null, "unknown_default");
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