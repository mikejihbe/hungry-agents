import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  costUsdForUsage,
  invalidatePricingCatalogCache,
  priceForModel,
} from "../src/pricing/catalog.js";
import { parseLiteLlmPriceBody } from "../src/pricing/refresh.js";
import { resolveHungryPaths } from "../src/paths.js";

describe("Pricing catalog", () => {
  it("prices cache tiers from bundled fallback", () => {
    const paths = resolveHungryPaths(
      {
        HUNGRY_AGENTS_STATE_DIR: mkdtempSync(join(tmpdir(), "ha-price-")),
      },
      "darwin",
    );
    const p = priceForModel("claude-opus-5-5-20251101", paths);
    assert.equal(p.matched_prefix, "claude-opus-5-5");
    const usd = costUsdForUsage(
      "claude-opus-5-5",
      { input: 1_000_000, output: 0, cache_write: 0, cache_read: 0 },
      paths,
    );
    assert.equal(usd, 4);
    rmSync(paths.stateDir, { recursive: true, force: true });
  });

  it("prefers refreshed cache entries over bundled fallback", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ha-price-cache-"));
    const paths = resolveHungryPaths(
      { HUNGRY_AGENTS_STATE_DIR: stateDir },
      "darwin",
    );
    writeFileSync(
      paths.pricingCacheFile,
      JSON.stringify({
        version: 1,
        fetched_at_ms: Date.now(),
        source: "test",
        prefixes: {
          "claude-opus-5-5": [99, 99, 99, 99],
        },
      }),
    );
    invalidatePricingCatalogCache();
    const p = priceForModel("claude-opus-5-5", paths);
    assert.equal(p.source, "cache");
    assert.equal(p.input_mtok, 99);
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("parses LiteLLM catalog into prefix rows", () => {
    const body = {
      "anthropic.claude-opus-5-5": {
        input_cost_per_token: 4e-6,
        output_cost_per_token: 2e-5,
        cache_creation_input_token_cost: 5e-6,
        cache_read_input_token_cost: 2e-7,
      },
    };
    const prefixes = parseLiteLlmPriceBody(body);
    const row = prefixes["claude-opus-5-5"];
    assert.ok(row);
    assert.equal(row[0], 4);
    assert.equal(row[1], 20);
    assert.equal(row[2], 5);
    assert.ok(Math.abs(row[3] - 0.2) < 1e-9);
  });
});