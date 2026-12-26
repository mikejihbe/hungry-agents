import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { COMMANDS, findHelpPage, helpRequest, renderHelpPage } from "../src/cli/help.js";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "ha-help-"));
  const env = {
    ...process.env,
    HOME: join(root, "home"),
    HUNGRY_AGENTS_CONFIG_DIR: join(root, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(root, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(root, "state"),
  };
  mkdirSync(env.HOME);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["dist/cli.mjs", ...args], { env, encoding: "utf8" });
  return { root, env, run };
}

test("every command prints its own help, with usage and examples", () => {
  const paths = [...Object.keys(COMMANDS), "list", "rm", "remove"];
  assert.ok(paths.length > 40, `found only ${paths.length}: ${paths.join(", ")}`);
  const s = sandbox();
  for (const path of paths) {
    const words = path.split(" ");
    const key = findHelpPage(words);
    const alias = ["list", "rm", "remove"].includes(path);
    assert.ok(key && (alias || key === path), `"${path}" has no help page`);
    const res = s.run(...words, "--help");
    assert.equal(res.status, 0, `${path}: ${res.stderr}`);
    assert.equal(res.stdout, renderHelpPage(key), path);
    assert.match(res.stdout, /\nUsage:\n  hungry-agents /, path);
    assert.match(res.stdout, /\nExamples:\n  hungry-agents /, path);
  }
  assert.deepEqual(readdirSync(s.root), ["home"], "--help created files");
});

test("--help works on the built CLI and changes nothing", () => {
  const s = sandbox();
  for (const args of [["install", "--help"], ["uninstall", "--purge-state", "-h"], ["init", "--help"], ["help", "account", "set"], ["logout", "claude:work", "--help"], ["config", "--help"]]) {
    const res = s.run(...args);
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    assert.match(res.stdout, /Examples:/);
  }
  assert.deepEqual(readdirSync(s.root), ["home"]);
  assert.deepEqual(readdirSync(s.env.HOME), []);
});

test("--help after -- belongs to the harness", () => {
  assert.equal(helpRequest(["open", "--", "--help"]), null);
  assert.equal(helpRequest(["mcp", "add", "x", "--", "tool", "-h"]), null);
  assert.equal(helpRequest(["mcp", "add", "x", "--help"]), "mcp add");
});

test("errors say what to do next", () => {
  const s = sandbox();
  assert.equal(s.run("login", "claude", "work", "--register-only", "--no-install").status, 0);
  assert.match(s.run("account", "set", "nope", "--disable").stderr, /Account "nope" not found\.\n  Accounts: claude:work/);
  assert.match(s.run("status", "--bogus").stderr, /See: hungry-agents status --help/);
  assert.match(s.run("account", "bogus").stderr, /See: hungry-agents account --help/);
  assert.match(s.run("resume", "zzzz").stderr, /agents status --all/);
});

test("logout --purge --dry-run keeps the account and its sign-in", () => {
  const s = sandbox();
  assert.equal(s.run("login", "claude", "work", "--register-only", "--no-install").status, 0);
  const profile = join(s.env.HUNGRY_AGENTS_DATA_DIR, "profiles", "claude__work");
  writeFileSync(join(profile, "token"), "x");
  const config = readFileSync(join(s.env.HUNGRY_AGENTS_CONFIG_DIR, "config.toml"), "utf8");
  const res = s.run("logout", "claude:work", "--purge", "--dry-run");
  assert.match(res.stdout, /nothing was changed[\s\S]*Would delete profile directory/);
  assert.ok(existsSync(join(profile, "token")));
  assert.equal(readFileSync(join(s.env.HUNGRY_AGENTS_CONFIG_DIR, "config.toml"), "utf8"), config);
});

test("uninstall --dry-run removes nothing", () => {
  const s = sandbox();
  assert.equal(s.run("install").status, 0);
  const rc = join(s.env.HOME, ".zshenv");
  const before = readFileSync(rc, "utf8");
  const res = s.run("uninstall", "--purge-state", "--purge-profiles", "--dry-run");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Would remove:[\s\S]*shims/);
  assert.equal(readFileSync(rc, "utf8"), before);
  assert.ok(existsSync(join(s.env.HUNGRY_AGENTS_STATE_DIR)));
  assert.ok(existsSync(join(s.env.HUNGRY_AGENTS_DATA_DIR, "shims", "claude")));
});
