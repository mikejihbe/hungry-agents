import type { HungryPaths } from "../paths.js";
import { atomicWriteJson } from "../state/fs-store.js";
import { invalidatePricingCatalogCache, readPricingCache } from "./catalog.js";
import type { PricingCacheFile } from "./types.js";

const PRICING_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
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
  if (k.includes("grok") || k.startsWith("gpt-")) return 40;
  return 0;
}

function extractModelPrefix(rawKey: string): string | null {
  const match = rawKey.match(/(claude-[a-z0-9.-]+|grok-[a-z0-9.-]+|composer-[a-z0-9.-]+|gpt-[a-z0-9.-]+)/i);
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
  const prefixes: PricingCacheFile["prefixes"] = {};
  // Best entries last, so that they win.
  const keys = Object.keys(body).reverse().sort((a, b) => canonicalKeyScore(a) - canonicalKeyScore(b));
  for (const key of keys) {
    const prefix = extractModelPrefix(key);
    const model = body[key] as Record<string, unknown> | null;
    if (!prefix || typeof model !== "object" || model === null) continue;
    const input = perTokenToMtok(model["input_cost_per_token"]);
    const output = perTokenToMtok(model["output_cost_per_token"]);
    if (input === null || output === null) continue;
    // LiteLLM omits cache pricing for some models; Anthropic's standard
    // cache multipliers are 1.25x input for writes and 0.1x for reads.
    const cacheWrite = perTokenToMtok(model["cache_creation_input_token_cost"]) ?? input * 1.25;
    const cacheRead = perTokenToMtok(model["cache_read_input_token_cost"]) ?? input * 0.1;
    prefixes[prefix] = [input, output, cacheWrite, cacheRead];
  }
  return prefixes;
}

/** Returns how many model prefixes the new catalog has. */
async function fetchAndWritePricingCache(paths: HungryPaths): Promise<number> {
  const res = await fetch(LITELLM_URL, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from LiteLLM price catalog`);
  const prefixes = parseLiteLlmPriceBody((await res.json()) as Record<string, unknown>);
  const count = Object.keys(prefixes).length;
  if (count < 5) throw new Error("LiteLLM catalog parsed to too few model prefixes");
  const cache: PricingCacheFile = { version: 1, fetched_at_ms: Date.now(), source: "litellm", prefixes };
  atomicWriteJson(paths.pricingCacheFile, cache);
  invalidatePricingCatalogCache();
  return count;
}

/**
 * If the on-disk pricing cache is older than one week, try to refresh it.
 * Never throws; callers proceed with bundled fallback when refresh fails.
 */
export async function maybeRefreshPricingCatalog(paths: HungryPaths): Promise<void> {
  if (process.env["HUNGRY_AGENTS_SKIP_PRICING_REFRESH"] === "1") return;
  const fetchedAt = readPricingCache(paths)?.fetched_at_ms ?? 0;
  if (Date.now() - fetchedAt <= PRICING_REFRESH_TTL_MS) return;
  try {
    const count = await fetchAndWritePricingCache(paths);
    process.stderr.write(`[hungry-agents] refreshed API price catalog (${count} model prefixes)\n`);
  } catch (err) {
    const reason = !(err instanceof Error)
      ? String(err)
      : err.name === "TimeoutError"
        ? "pricing fetch timed out"
        : err.message;
    process.stderr.write(
      `[hungry-agents] warning: could not refresh API price catalog (${reason}); using bundled fallback rates\n`,
    );
  }
}
