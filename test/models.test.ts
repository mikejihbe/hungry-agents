import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { describe, it } from "node:test";
import { parseModelList, refreshModelLists } from "../src/collectors/models.js";
import { KNOWN_MODELS, modelListFile, newestModel, readModelList, withCurrentModel } from "../src/config/models.js";
import { loadConfig, loadConfigFromTomlString } from "../src/config/schema.js";
import { invalidatePricingCatalogCache, priceForModel } from "../src/pricing/catalog.js";
import { modelListChecks, modelTurnChecks } from "../src/smoke/models.js";
import { CAPABILITY_TIERS } from "../src/types.js";
import { sandbox, withEnv, writeJson } from "./helpers.js";

const GROK_LIST = (...ids: string[]) =>
  `You are logged in with grok.com.\n\nDefault model: ${ids[0]}\n\nAvailable models:\n  * ${ids[0]} (default)\n` +
  ids.slice(1).map((id) => `  - ${id}\n`).join("");

describe("newestModel", () => {
  for (const [name, pattern, ids, expected] of [
    ["compares versions as numbers", "grok-*", ["grok-4.9", "grok-4.10", "grok-4"], "grok-4.10"],
    ["leaves variants alone", "grok-*", ["grok-4.7", "grok-5-build-fast", "grok-5-mini"], "grok-4.7"],
    ["does not take a date for a version", "grok-*", ["grok-4.7", "grok-4-0709"], "grok-4.7"],
    ["keeps family and effort", "gemini-*-neon-high", ["gemini-4-neon-high", "gemini-5-neon-low", "gemini-5-carbon-high"], "gemini-4-neon-high"],
    ["finds nothing in another family", "composer-*", ["grok-4.7"], undefined],
  ] as const) {
    it(name, () => assert.equal(newestModel(pattern, [...ids]), expected));
  }
});

describe("parseModelList", () => {
  for (const [cli, text, expected] of [
    ["grok", GROK_LIST("grok-4.7", "grok-4.6"), ["grok-4.7", "grok-4.6"]],
    ["agy", "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\n", ["gemini-4-neon-high"]],
    ["cursor", "Available models\n\nauto - Auto (default)\ncomposer-2.5 - Composer 2.5 (current)\n", ["composer-2.5"]],
  ] as const) {
    it(`reads ${cli}'s list`, () => assert.deepEqual(parseModelList(text), expected));
  }
  it("refuses the list Grok gives when signed out", () => {
    assert.throws(() => parseModelList(`You are not authenticated.\n${GROK_LIST("grok-4.6")}`), /signed out/);
  });
});

describe("an account's model", () => {
  it("has a known id behind every default, with no list read", () => {
    for (const id of ["grok:a", "agy:a", "cursor:a"]) {
      const s = sandbox();
      const account = s.account(id);
      rmSync(modelListFile(s.paths, id));
      for (const tier of CAPABILITY_TIERS) {
        const { model } = withCurrentModel(account, account.models[tier]!, s.paths);
        assert.ok(model && KNOWN_MODELS[account.cli]!.includes(model), `${id} ${tier}`);
        assert.doesNotMatch(model, /fast/, "fast variants cost more");
      }
    }
  });

  it("follows the CLI's list, and keeps it when a later check fails", async () => {
    const s = sandbox();
    const account = s.account("grok:work");
    const model = () => withCurrentModel(account, account.models.medium!, s.paths).model;
    const expire = () => {
      const list = readModelList(s.paths, account.id)!;
      writeJson(modelListFile(s.paths, account.id), { ...list, checked_at_ms: 0 });
    };
    const refresh = (script: string) => {
      s.fakeCli("grok", `#!/bin/sh\n${script}\n`);
      return withEnv({ PATH: s.env["PATH"]! }, () => refreshModelLists([account], s.paths));
    };
    expire();
    await refresh(`cat <<'EOF'\n${GROK_LIST("grok-5.1", "grok-4.7")}EOF`);
    assert.equal(model(), "grok-5.1");
    await refresh("exit 1");
    assert.equal(readModelList(s.paths, account.id)!.ok, true, "a fresh list is not read again");
    expire();
    await refresh("exit 1");
    assert.equal(readModelList(s.paths, account.id)!.ok, false);
    assert.equal(model(), "grok-5.1");
  });

  it("is left to the CLI when it lists no match, and stays when it is exact", () => {
    const s = sandbox();
    const account = s.account("cursor:team");
    writeJson(modelListFile(s.paths, account.id), { checked_at_ms: Date.now(), ok: true, models: ["grok-9-high"] });
    const resolve = (model: string) => withCurrentModel(account, { ...account.models.low!, model }, s.paths).model;
    assert.equal(resolve("composer-*"), undefined);
    assert.equal(resolve("composer-2.5"), "composer-2.5");
  });
});

it("prices each of Grok's models by its own bundled entry", () => {
  const { paths } = sandbox();
  invalidatePricingCatalogCache();
  const prices = KNOWN_MODELS.grok!.map((id) => [id, ...priceForModel(id, paths)]);
  assert.deepEqual(prices, [
    ["grok-4.7", 2, 6, 2.5, 0.5],
    ["grok-4.7-build-fast", 4, 12, 5, 1],
    ["grok-4.6", 2, 6, 2.5, 0.5],
    ["grok-4.5", 2, 6, 2.5, 0.3],
    ["composer-2.5", 2, 10, 2.5, 0.2],
  ]);
});

describe("config saved with the old defaults", () => {
  it("moves to families once, leaving other choices and later pins", () => {
    const s = sandbox();
    const { models } = s.account("grok:work");
    Object.assign(models.max!, { model: "grok-4.7", effort: "high" });
    Object.assign(models.medium!, { model: "composer-2.5", effort: "medium" });
    Object.assign(models.low!, { model: "grok-4.5", effort: "low" });
    s.save();
    const toml = readFileSync(s.paths.configFile, "utf8");
    const chosen = (config: ReturnType<typeof loadConfig>) =>
      (["max", "medium", "low"] as const).map((t) => `${config.accounts[0]!.models[t]!.model} ${config.accounts[0]!.models[t]!.effort}`);
    assert.deepEqual(chosen(loadConfig(s.paths)), ["grok-4.7 high", "composer-2.5 medium", "grok-4.5 low"]);
    const old = loadConfigFromTomlString(toml.replace("model_patterns = true", ""), s.paths);
    assert.deepEqual(chosen(old), ["grok-* xhigh", "grok-* medium", "grok-4.5 low"]);
  });
});

it("smoke fails a tier whose model is gone and warns about one we have not seen", async () => {
  const s = sandbox();
  const account = s.account("grok:work");
  account.models.low!.model = "composer-2.5";
  s.fakeCli("grok", `#!/bin/sh\ncat <<'EOF'\n${GROK_LIST("grok-9.9", "grok-4.7")}EOF\n`);
  const checks = await withEnv({ PATH: s.env["PATH"]! }, () => modelListChecks(account));
  const found = Object.fromEntries(checks.map((c) => [c.id.split(":").pop(), `${c.severity} ${c.detail}`]));
  assert.deepEqual(found, {
    max: "pass grok-* → grok-9.9",
    high: "pass grok-* → grok-9.9",
    medium: "pass grok-* → grok-9.9",
    low: "fail composer-2.5 → not listed",
    new: "warn New: grok-9.9",
  });
});


it("smoke tests Fable itself when a regular Claude launch would downgrade it", async () => {
  const s = sandbox();
  const account = s.account("claude:personal", { collector: "manual" });
  delete account.models.low;
  delete account.models.medium;
  s.save();
  s.fakeCli("claude", `#!${process.execPath}
const args = process.argv.slice(2);
if (args[args.indexOf("--model") + 1] === "fable") {
  console.error("Fable requires usage credits.");
  process.exit(1);
}
console.log("SMOKED-MODEL");
`);
  const checks = await withEnv({ ...s.dirs, HOME: s.tmp, PATH: s.env["PATH"]! }, () => modelTurnChecks(account));
  assert.deepEqual(checks.map((c) => [c.id.split(":").at(-1), c.severity]), [["max", "fail"], ["high", "pass"]]);
  assert.match(checks[0]!.detail, /Fable requires usage credits/);
});
