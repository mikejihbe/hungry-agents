import { HARNESS_FOOTPRINT } from "../src/launch/harness-footprint.js";
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureAgyProfileIntegration } from "../src/launch/agy-hooks.js";
import { ensureCodexHooks } from "../src/launch/codex.js";
import { ensureOpenCodeProviderConfig } from "../src/launch/profile-setup.js";
import { sandbox } from "./helpers.js";

const BROKEN = '{ "a": {}, }';

function agyHome() {
  const { paths, tmp } = sandbox();
  const dir = join(tmp, ".gemini", "config");
  mkdirSync(dir, { recursive: true });
  const env = { HOME: tmp };
  const ensure = () => ensureAgyProfileIntegration(env, HARNESS_FOOTPRINT.agy.user(paths, env));
  return { ensure, hooks: join(dir, "hooks.json"), mcp: join(dir, "mcp_config.json"), tmp };
}

for (const name of ["hooks", "mcp"] as const) {
  test(`an agy ${name} file we cannot parse stops the launch and is left as it was`, () => {
    const home = agyHome();
    writeFileSync(home[name], BROKEN);
    assert.throws(home.ensure, /is not valid JSON/);
    assert.equal(readFileSync(home[name], "utf8"), BROKEN);
  });
}

test("a blank agy hooks.json is filled in", () => {
  const home = agyHome();
  writeFileSync(home.hooks, "\n");
  home.ensure();
  assert.match(readFileSync(home.hooks, "utf8"), /hungry-agents/);
});

test("a symlinked agy hooks.json stays a link", { skip: process.platform === "win32" }, () => {
  const home = agyHome();
  const real = join(home.tmp, "dotfiles-hooks.json");
  writeFileSync(real, "{}");
  symlinkSync(real, home.hooks);
  home.ensure();
  assert.ok(lstatSync(home.hooks).isSymbolicLink());
  assert.match(readFileSync(real, "utf8"), /hungry-agents/);
});

test("a codex hooks.json we cannot parse is left as it was", () => {
  const { tmp } = sandbox();
  const file = join(tmp, "hooks.json");
  writeFileSync(file, BROKEN);
  assert.throws(() => ensureCodexHooks(tmp, join(tmp, "data"), null), /is not valid JSON/);
  assert.equal(readFileSync(file, "utf8"), BROKEN);
});

for (const [what, mine] of [
  ["only names a model", { model: "a" }],
  ["names two different models", { $schema: "s", model: "a", small_model: "b" }],
  ["adds to our local provider", { provider: { omlx: { name: "Local Inference (x)" } }, theme: "dark" }],
] as const) {
  test(`an opencode.json that ${what} is left alone`, () => {
    const s = sandbox();
    const account = s.account("opencode:a");
    mkdirSync(account.profile_dir!, { recursive: true });
    const file = join(account.profile_dir!, "opencode.json");
    writeFileSync(file, JSON.stringify(mine));
    ensureOpenCodeProviderConfig(file, account, account.models.medium!);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), mine);
  });
}
