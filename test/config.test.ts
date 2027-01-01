import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "smol-toml";
import { loadConfig, loadConfigFromTomlString } from "../src/config/schema.js";
import { sandbox } from "./helpers.js";

/** One account; `more` goes inside it, and `after` follows it. */
const account = (more = "", after = "") => `[[accounts]]
id = "claude:a"
cli = "claude"
collector = "manual"
${more}
[accounts.models.medium]
model = "m"
${after}`;
const WINDOW = '[[accounts.windows]]\nid = "5h"\nduration_hours = 5';

test("a bad config is refused, saying what is wrong", () => {
  for (const [toml, message] of [
    ["not toml [", /Invalid TOML/],
    ["version = 3", /Unsupported config version/],
    ["[defaults]\nwarn_watermark = 0.95", /Watermarks must satisfy/],
    ["[defaults]\nrollover_watermark = 1.5", /rollover_watermark/],
    ["[defaults]\nwrap_up_grace_calls = 2.5", /integer in \[0, 20\]/],
    ["[defaults]\nprobe_interval_sec = nan", /probe_interval_sec/],
    ["[defaults]\nprobe_interval_sec = 900", /max_probe_staleness_sec \(600\)/],
    ['[defaults]\ndefault_tier = "huge"', /must be one of/],
    [account() + account(), /Duplicate account id/],
    [account("", `${WINDOW}\n${WINDOW}`), /Duplicate window id/],
    [account("", `windows = ["7d"]\n${WINDOW}`), /unknown window "7d"/],
    [account("max_concurrency = 0"), /positive integer/],
    [account("included_only = true"), /at least one quota window/],
  ] as const) {
    assert.throws(() => loadConfigFromTomlString(toml), message, toml);
  }
});

test("old and shorthand settings are understood", () => {
  const toml = account('overage_capable = true\nenv = { TOKEN_FILE = "~/token" }', WINDOW);
  const [parsed] = loadConfigFromTomlString(toml).accounts;
  assert.equal(parsed?.included_only, true);
  assert.equal(parsed?.env["TOKEN_FILE"], join(homedir(), "token"));
});

test("a saved refresh interval stays pinned through the sparse migration", () => {
  for (const [toml, seconds] of [
    ["", 600],
    ["probe_interval_sec = 180", 180],
    ["probe_interval_sec = 240", 240],
    ["probe_interval_sec = 180\nmax_probe_staleness_sec = 300", 180],
    ["max_probe_staleness_sec = 300", 300],
  ] as const) {
    assert.equal(loadConfigFromTomlString(`[defaults]\n${toml}`).defaults.probe_interval_sec, seconds, toml);
  }
  const s = sandbox();
  s.save();
  assert.equal(s.cli("config", "set", "probe-interval", "180").status, 0);
  assert.equal(loadConfig(s.paths).defaults.probe_interval_sec, 180);
});

test("login and config show keep inherited defaults out of the file", () => {
  const s = sandbox();
  assert.equal(s.cli("init").status, 0);
  const disk = () => parse(readFileSync(s.paths.configFile, "utf8"));
  assert.deepEqual(Object.keys(disk()), ["version"]);

  const run = (...args: string[]) => {
    const result = s.cli(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  run("login", "claude", "work", "--register-only", "--no-install");
  assert.deepEqual(JSON.parse(JSON.stringify(disk())), {
    version: 2,
    accounts: [{ id: "claude:work", cli: "claude", use_harness_defaults: true }],
  });

  run("config", "set", "max-staleness", "300");
  run("config", "set", "cache-ttl", "300");
  run("account", "model", "claude:work", "--tier", "medium", "--model", "sonnet");
  const saved = disk();
  assert.deepEqual({ ...saved["defaults"] as object }, { max_probe_staleness_sec: 300, cache_ttl_sec: 300 });
  const stored = (saved["accounts"] as Record<string, unknown>[])[0]!;
  assert.equal(stored["windows"], undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(stored["models"])), { max: {}, high: {}, medium: { model: "sonnet" }, low: {} });
  const { config } = JSON.parse(run("config")) as { config: ReturnType<typeof loadConfig> };
  assert.equal(config.defaults.default_tier, "medium");
  assert.equal(config.defaults.probe_interval_sec, 300);
  assert.equal(config.accounts[0]?.models.medium?.effort, "medium");
  assert.equal(config.accounts[0]?.windows.length, 2);

  run("account", "set", "claude:work", "--hard-limit", "85%");
  const limited = (disk()["accounts"] as Record<string, unknown>[])[0]!;
  assert.deepEqual(JSON.parse(JSON.stringify(limited["windows"])), [
    { id: "5h", hard_limit: 0.85 },
    { id: "7d", hard_limit: 0.85 },
  ]);
  assert.match(run("account", "window", "claude:work", "7d", "--hard-limit", "80%"),
    /target=80\.0%, hard_limit=80\.0%/);
  run("account", "set", "claude:work", "--target", "80%");
  run("account", "set", "claude:work", "--hard-limit", "75%");
  assert.equal(loadConfig(s.paths).accounts[0]?.windows[0]?.target, 0.75);

  run("account", "model", "claude:work", "--tier", "low", "--rm");
  run("account", "window", "claude:work", "5h", "--rm");
  const modified = loadConfig(s.paths).accounts[0]!;
  assert.equal(modified.models.low, undefined);
  assert.deepEqual(modified.windows.map((w) => w.id), ["7d"]);
});

test("saving legacy config preserves ambiguous pins and migrates the included-only alias", () => {
  const s = sandbox();
  mkdirSync(s.paths.configDir, { recursive: true });
  const file = s.paths.configFile;
  const legacy = `version = 1
model_patterns = true
custom_setting = "keep me"
[defaults]
probe_interval_sec = 180
cache_ttl_sec = 300
${account('overage_capable = true\nenabled = true\nprofile_dir = "~/old-profile"\nenv = { TOKEN_FILE = "~/token" }', WINDOW)}`;
  writeFileSync(file, legacy);
  const shown = s.cli("config", "show");
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(readFileSync(file, "utf8"), legacy);

  const result = s.cli("config", "set", "cache-bonus", "0.3");
  assert.equal(result.status, 0, result.stderr);
  const saved = parse(readFileSync(file, "utf8"));
  assert.equal(saved["version"], 2);
  assert.equal(saved["model_patterns"], undefined);
  assert.equal(saved["custom_setting"], "keep me");
  assert.deepEqual({ ...saved["defaults"] as object }, { probe_interval_sec: 180, cache_ttl_sec: 300, max_cache_stickiness_bonus: 0.3 });
  const [stored] = saved["accounts"] as Record<string, unknown>[];
  assert.equal(stored!["overage_capable"], undefined);
  assert.equal(stored!["included_only"], true);
  assert.equal(stored!["enabled"], true);
  assert.equal(stored!["profile_dir"], "~/old-profile");
  assert.deepEqual({ ...stored!["env"] as object }, { TOKEN_FILE: "~/token" });
});

test("a mistyped command changes nothing and says so", () => {
  const s = sandbox();
  s.config.defaults.wrap_up_grace_calls = 9;
  s.account("claude:work", { max_concurrency: 3 });
  s.save();
  const before = readFileSync(s.paths.configFile, "utf8");
  for (const [args, message] of [
    [["config", "set", "grace-calls", "abc"], /wrap_up_grace_calls/],
    [["config", "set", "probe-interval", "5m"], /probe_interval_sec/],
    [["config", "set", "max-staleness", "x"], /max_probe_staleness_sec/],
    [["config", "set", "cache-ttl", "x"], /cache_ttl_sec/],
    [["config", "set", "cache-bonus", "x"], /finite number/],
    [["config", "set"], /Usage: hungry-agents config set/],
    [["account", "set", "claude:work", "--concurrency", "two"], /max_concurrency/],
    [["dispatch", "--tier", "huge", "--prompt", "hi"], /Invalid --tier "huge"/],
    [["dispatch", "--cli", "vim", "--prompt", "hi"], /Invalid --cli "vim"/],
  ] as const) {
    const res = s.cli(...args);
    assert.notEqual(res.status, 0, args.join(" "));
    assert.match(res.stderr, message);
    assert.equal(readFileSync(s.paths.configFile, "utf8"), before, args.join(" "));
  }
});
