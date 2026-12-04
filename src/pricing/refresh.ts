import { existsSync, readFileSync } from "node:fs";
import { HungryPaths } from "../paths.js";
import { atomicWriteJson } from "../state/fs-store.js";
import { invalidatePricingCatalogCache } from "./catalog.js";
import { MtokRates, PricingCacheFile } from "./types.js";

export const PRICING_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LITELLM_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const FETCH_TIMEOUT_MS = 20_000;

/** Prefer canonical Anthropic catalog entries over regional/provider duplicates. */
function canonicalKeyScore(rawKey: string): number {
  const k = rawKey.toLowerCase();
  if (k.startsWith("anthropic.claude-") && !k.includes(":")) return 100;
  if (k.startsWith("claude-")) return 90;
  if (k.includes("anthropic.claude-")) return 70;
  if (k.includes("claude-")) return 50;
  if (k.includes("grok")) return 40;
  return 0;
}

function extractModelPrefix(rawKey: string): string | null {
  const match = rawKey.match(/(claude-[a-z0-9.-]+|grok-[a-z0-9.-]+|composer-[a-z0-9.-]+)/i);
  if (!match) return null;
  return match[1]!
    .toLowerCase()
    .replace(/@.*$/, "")
    .replace(/:.*$/, "")
    .replace(/\.$/, "");
}

function perTokenToMtok(perToken: unknown): number | null {
  const n = Number(perToken);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n * 1_000_000;
}

export function parseLiteLlmPriceBody(body: Record<string, unknown>): PricingCacheFile["prefixes"] {
  const best = new Map<string, { score: number; rates: MtokRates }>();

  for (const [rawKey, val] of Object.entries(body)) {
    if (typeof val !== "object" || val === null) continue;
    const obj = val as Record<string, unknown>;
    const prefix = extractModelPrefix(rawKey);
    if (!prefix) continue;

    const input = perTokenToMtok(obj.input_cost_per_token);
    const output = perTokenToMtok(obj.output_cost_per_token);
    if (input === null || output === null) continue;

    // LiteLLM omits cache pricing for some models; Anthropic's standard
    // cache multipliers are 1.25x input for writes and 0.1x for reads.
    const cacheWrite =
      perTokenToMtok(obj.cache_creation_input_token_cost) ?? input * 1.25;
    const cacheRead =
      perTokenToMtok(obj.cache_read_input_token_cost) ?? input * 0.1;

    const rates: MtokRates = [input, output, cacheWrite, cacheRead];
    const score = canonicalKeyScore(rawKey);
    const prev = best.get(prefix);
    if (!prev || score > prev.score) {
      best.set(prefix, { score, rates });
    }
  }

  const prefixes: PricingCacheFile["prefixes"] = {};
  for (const [prefix, { rates }] of best) {
    prefixes[prefix] = rates;
  }
  return prefixes;
}

export async function fetchAndWritePricingCache(
  paths: HungryPaths,
): Promise<{ ok: true; prefixCount: number } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(LITELLM_URL, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status} from LiteLLM price catalog` };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const prefixes = parseLiteLlmPriceBody(body);
    const prefixCount = Object.keys(prefixes).length;
    if (prefixCount < 5) {
      return { ok: false, error: "LiteLLM catalog parsed to too few model prefixes" };
    }

    const cache: PricingCacheFile = {
      version: 1,
      fetched_at_ms: Date.now(),
      source: "litellm",
      prefixes,
    };
    atomicWriteJson(paths.pricingCacheFile, cache);
    invalidatePricingCatalogCache();
    return { ok: true, prefixCount };
  } catch (err) {
    let msg: string;
    if (err instanceof Error) {
      msg = err.name === "AbortError" ? "pricing fetch timed out" : err.message;
    } else {
      msg = String(err);
    }
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export function readPricingCacheFetchedAt(paths: HungryPaths): number | null {
  if (!existsSync(paths.pricingCacheFile)) return null;
  try {
    const parsed = JSON.parse(
      readFileSync(paths.pricingCacheFile, "utf8"),
    ) as PricingCacheFile;
    return typeof parsed.fetched_at_ms === "number" ? parsed.fetched_at_ms : null;
  } catch {
    return null;
  }
}

/**
 * If the on-disk pricing cache is older than one week, try to refresh it.
 * Never throws; callers proceed with bundled fallback when refresh fails.
 */
export async function maybeRefreshPricingCatalog(
  paths: HungryPaths,
  log: (line: string) => void = (line) => process.stderr.write(line + "\n"),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (env.HUNGRY_AGENTS_SKIP_PRICING_REFRESH === "1") {
    return;
  }

  const fetchedAt = readPricingCacheFetchedAt(paths);
  const stale =
    fetchedAt === null || Date.now() - fetchedAt > PRICING_REFRESH_TTL_MS;
  if (!stale) {
    return;
  }

  const res = await fetchAndWritePricingCache(paths);
  if (res.ok) {
    log(
      `[hungry-agents] refreshed API price catalog (${res.prefixCount} model prefixes)`,
    );
    return;
  }
  log(
    `[hungry-agents] warning: could not refresh API price catalog (${res.error}); using bundled fallback rates`,
  );
}