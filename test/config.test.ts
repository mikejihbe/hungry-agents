import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
    ["version = 2", /Unsupported config version/],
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

test("the old refresh interval moves to today's once, and any other choice stays", () => {
  for (const [toml, seconds] of [
    ["", 600],
    ["probe_interval_sec = 180", 600],
    ["probe_interval_sec = 240", 240],
    ["probe_interval_sec = 180\nmax_probe_staleness_sec = 300", 300],
    ["max_probe_staleness_sec = 300", 300],
  ] as const) {
    assert.equal(loadConfigFromTomlString(`[defaults]\n${toml}`).defaults.probe_interval_sec, seconds, toml);
  }
  const s = sandbox();
  s.save();
  assert.equal(s.cli("config", "set", "probe-interval", "180").status, 0);
  assert.equal(loadConfig(s.paths).defaults.probe_interval_sec, 180);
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
