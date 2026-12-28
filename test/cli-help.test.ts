import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { COMMANDS, findHelpPage, helpRequest, renderHelpPage } from "../src/cli/help.js";
import { sandbox } from "./helpers.js";

test("every command prints its own help, with usage and examples", () => {
  const paths = [...Object.keys(COMMANDS), "list", "rm", "remove"];
  assert.ok(paths.length > 40, `found only ${paths.length}: ${paths.join(", ")}`);
  const s = sandbox();
  const files = () => readdirSync(s.tmp, { recursive: true });
  const before = files();
  for (const path of paths) {
    const words = path.split(" ");
    const key = findHelpPage(words);
    const alias = ["list", "rm", "remove"].includes(path);
    assert.ok(key && (alias || key === path), `"${path}" has no help page`);
    const res = s.cli(...words, "--help");
    assert.equal(res.status, 0, `${path}: ${res.stderr}`);
    assert.equal(res.stdout, renderHelpPage(key), path);
    assert.match(res.stdout, /\nUsage:\n  hungry-agents /, path);
    assert.match(res.stdout, /\nExamples:\n  hungry-agents /, path);
  }
  for (const args of [["uninstall", "--purge-state", "-h"], ["logout", "claude:work", "--help"], ["help", "account", "set"]]) {
    const res = s.cli(...args);
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    assert.match(res.stdout, /Examples:/);
  }
  assert.deepEqual(files(), before, "--help created files");
});

test("--help after -- belongs to the harness", () => {
  assert.equal(helpRequest(["open", "--", "--help"]), null);
  assert.equal(helpRequest(["mcp", "add", "x", "--", "tool", "-h"]), null);
  assert.equal(helpRequest(["mcp", "add", "x", "--help"]), "mcp add");
});

test("errors say what to do next", () => {
  const s = sandbox();
  assert.equal(s.cli("login", "claude", "work", "--register-only", "--no-install").status, 0);
  assert.match(s.cli("account", "set", "nope", "--disable").stderr, /Account "nope" not found\.\n  Accounts: claude:work/);
  assert.match(s.cli("status", "--bogus").stderr, /See: hungry-agents status --help/);
  assert.match(s.cli("account", "bogus").stderr, /See: hungry-agents account --help/);
  assert.match(s.cli("resume", "zzzz").stderr, /agents status --all/);
});

test("logout --purge --dry-run keeps the account and its sign-in", () => {
  const s = sandbox();
  assert.equal(s.cli("login", "claude", "work", "--register-only", "--no-install").status, 0);
  const profile = join(s.paths.profilesDir, "claude__work");
  writeFileSync(join(profile, "token"), "x");
  const config = readFileSync(s.paths.configFile, "utf8");
  const res = s.cli("logout", "claude:work", "--purge", "--dry-run");
  assert.match(res.stdout, /nothing was changed[\s\S]*Would delete profile directory/);
  assert.ok(existsSync(join(profile, "token")));
  assert.equal(readFileSync(s.paths.configFile, "utf8"), config);
});

test("uninstall --dry-run removes nothing", () => {
  const s = sandbox();
  assert.equal(s.cli("install").status, 0);
  const rc = join(s.tmp, ".zshenv");
  const before = readFileSync(rc, "utf8");
  const res = s.cli("uninstall", "--purge-state", "--purge-profiles", "--dry-run");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Would remove:[\s\S]*shims/);
  assert.equal(readFileSync(rc, "utf8"), before);
  assert.ok(existsSync(s.paths.stateDir));
  assert.ok(existsSync(join(s.paths.shimsDir, "claude")));
});
