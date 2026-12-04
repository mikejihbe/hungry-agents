/** Per-million-token USD rates (API list price). */
export interface ModelPriceRates {
  input_mtok: number;
  output_mtok: number;
  cache_write_mtok: number;
  cache_read_mtok: number;
  matched_prefix: string | null;
  source: "cache" | "fallback" | "unknown_default";
}

export interface TokenUsageSlice {
  input: number;
  output: number;
  cache_write: number;
  cache_read: number;
}

export interface PricingCacheFile {
  version: 1;
  fetched_at_ms: number;
  source: string;
  /** Longest-prefix wins; keys are normalized model id prefixes (e.g. claude-opus-5-5). */
  prefixes: Record<
    string,
    [number, number, number, number]
  >;
}