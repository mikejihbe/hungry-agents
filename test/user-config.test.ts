import { parse } from "smol-toml";
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import {
  importLine,
  mergeGrokConfig,
  shareUserConfig,
  userConfigDir,
  writeClaudeSessionSettings,
} from "../src/launch/user-config.js";
import { tempDir } from "./helpers.js";

let home: string;
let profile: string;

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text, "utf8");
};
const read = (file: string) => readFileSync(file, "utf8");
const exists = (file: string) => Boolean(lstatSync(file, { throwIfNoEntry: false }));

const claude = (dir = profile) => shareUserConfig("claude", home, join(home, ".claude"), dir);

beforeEach(() => {
  home = tempDir();
  profile = join(home, "profile");
  mkdirSync(profile);
});

describe("shareUserConfig for claude", () => {
  it("imports CLAUDE.md once and keeps the profile's own text", () => {
    put(join(home, ".claude", "CLAUDE.md"), "mine\n");
    put(join(profile, "CLAUDE.md"), "account only");
    claude();
    claude();
    assert.equal(read(join(profile, "CLAUDE.md")), "account only\n@~/.claude/CLAUDE.md\n");
  });

  it("links entries beside the profile's own, never over them", () => {
    put(join(home, ".claude", "skills", "a", "SKILL.md"), "user a");
    put(join(home, ".claude", "skills", "b", "SKILL.md"), "user b");
    put(join(home, ".claude", "skills", "synced", "x"), "other account");
    put(join(home, ".claude", "rules", "style.md"), "rule");
    put(join(profile, "skills", "b", "SKILL.md"), "profile b");
    claude();
    assert.equal(read(join(profile, "skills", "a", "SKILL.md")), "user a");
    assert.equal(read(join(profile, "skills", "b", "SKILL.md")), "profile b");
    assert.equal(read(join(profile, "rules", "style.md")), "rule");
    assert.equal(exists(join(profile, "skills", "synced")), false);
  });

  it("drops a link once the user deletes its source", () => {
    put(join(home, ".claude", "agents", "gone.md"), "x");
    claude();
    rmSync(join(home, ".claude", "agents"), { recursive: true });
    claude();
    assert.equal(exists(join(profile, "agents", "gone.md")), false);
  });

  it("does nothing when there is no user config or the profile is it", () => {
    claude();
    assert.equal(exists(join(profile, "CLAUDE.md")), false);
    const own = join(home, ".claude");
    put(join(own, "CLAUDE.md"), "mine\n");
    claude(own);
    assert.equal(read(join(own, "CLAUDE.md")), "mine\n");
  });
});

describe("shareUserConfig for grok", () => {
  it("links AGENTS.md and agents into GROK_HOME", () => {
    put(join(home, ".grok", "AGENTS.md"), "global");
    put(join(home, ".grok", "agents", "r.md"), "agent");
    shareUserConfig("grok", home, join(home, ".grok"), profile);
    assert.equal(realpathSync(join(profile, "AGENTS.md")), realpathSync(join(home, ".grok", "AGENTS.md")));
    assert.equal(read(join(profile, "agents", "r.md")), "agent");
  });
});

describe("portability", () => {
  it("copies and refreshes files where symlinks are refused", () => {
    const source = join(home, ".claude");
    const refuse = (() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    }) as unknown as typeof symlinkSync;
    put(join(source, "rules", "r.md"), "one");
    shareUserConfig("claude", home, source, profile, refuse);
    put(join(source, "rules", "r.md"), "two");
    shareUserConfig("claude", home, source, profile, refuse);
    assert.equal(read(join(profile, "rules", "r.md")), "two");
    rmSync(join(source, "rules", "r.md"));
    shareUserConfig("claude", home, source, profile, refuse);
    assert.equal(exists(join(profile, "rules", "r.md")), false);
  });

  it("finds the user's own config dir, not a profile's", () => {
    const pick = (env: NodeJS.ProcessEnv) =>
      userConfigDir({ env, variable: "CLAUDE_CONFIG_DIR", fallback: "/fallback", managedRoot: join(home, "data") });
    const custom = join(home, "custom");
    assert.equal(pick({}), "/fallback");
    assert.equal(pick({ CLAUDE_CONFIG_DIR: custom }), custom);
    assert.equal(pick({ CLAUDE_CONFIG_DIR: join(home, "data", "profiles", "a") }), "/fallback");
    assert.equal(pick({ HUNGRY_AGENTS_USER_CLAUDE_CONFIG_DIR: custom }), custom);
  });

  it("writes import paths claude can follow", () => {
    assert.equal(importLine(home, join(home, "my config", "CLAUDE.md")), "@~/my\\ config/CLAUDE.md");
  });

  it("passes the user's settings through with the launch's own keys", () => {
    put(join(home, ".claude", "settings.json"), '{"env":{"A":"1"}}');
    const file = writeClaudeSessionSettings(join(home, ".claude"), join(profile, "hungry-agents-settings.json"), { x: true });
    assert.deepEqual(JSON.parse(read(file!)), { env: { A: "1" }, x: true });
  });
});

describe("mergeGrokConfig", () => {
  const source = join(tempDir(), "grok");
  const account = tempDir();
  const user = (toml: string) => put(join(source, "config.toml"), toml);
  const merged = () => {
    mergeGrokConfig(source, account, (toml) => toml);
    return structuredClone(parse(read(join(account, "config.toml"))));
  };

  it("follows the user's file, keeps what the account set, and leaves consent behind", () => {
    put(join(account, "config.toml"), "[marketplace]\nauto = true\n");
    user('[ui]\nyolo = true\ncompact = true\n[consent]\naccount = "me"\n');
    assert.deepEqual(merged(), { marketplace: { auto: true }, ui: { yolo: true, compact: true } });

    // Grok changes one key in the account; the user changes it too and drops another.
    put(join(account, "config.toml"), "[marketplace]\nauto = true\n[ui]\nyolo = false\ncompact = true\n");
    user("[ui]\nyolo = true\nwidth = 80\n");
    assert.deepEqual(merged(), { marketplace: { auto: true }, ui: { yolo: false, width: 80 } });
  });
});
