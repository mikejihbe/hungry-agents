/** Where `login` puts each account's sign-in and limits. */
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ensureCursorIsolatedHome, planCursorIsolation } from "../src/launch/cursor-isolation.js";
import { ensureGrokProfileHooks } from "../src/launch/profile-setup.js";
import type { AccountSpec, HungryConfig } from "../src/types.js";
import { sandbox, tempDir, withEnv } from "./helpers.js";

function loginSandbox() {
  const s = sandbox();
  const ok = (...args: string[]) => {
    const res = s.cli(...args);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const account = (id: string): AccountSpec => {
    const { config } = JSON.parse(ok("config", "show")) as { config: HungryConfig };
    return config.accounts.find((a) => a.id === id) ?? assert.fail(`account ${id} not found in config`);
  };
  return { ...s, ok, login: (...args: string[]) => ok("login", ...args, "--register-only"), registered: account };
}

describe("cursor isolation", () => {
  it("redirects the config home each platform uses", () => {
    const at = (...path: string[]) => join("/tmp/p", ...path);
    const darwin = planCursorIsolation("/tmp/p", "darwin");
    assert.deepEqual([darwin.env["HOME"], darwin.homeDir], [at("home"), at("home")]);
    assert.equal(darwin.env["XDG_CONFIG_HOME"], at("home", ".config"));
    assert.equal(darwin.authFile, at("home", ".cursor", "auth.json"));

    const linux = planCursorIsolation("/tmp/p", "linux");
    assert.deepEqual([linux.env["HOME"], linux.homeDir], [undefined, null]);
    assert.equal(linux.env["XDG_CONFIG_HOME"], "/tmp/p");
    assert.equal(linux.env["CURSOR_DATA_DIR"], at("data"));
    assert.equal(linux.authFile, at("cursor", "auth.json"));

    const windows = planCursorIsolation("/tmp/p", "win32");
    assert.deepEqual([windows.env["APPDATA"], windows.homeDir], ["/tmp/p", null]);
    assert.equal(windows.authFile, at("Cursor", "auth.json"));
    for (const plan of [darwin, linux, windows]) assert.equal(plan.env["AGENT_CLI_CREDENTIAL_STORE"], "file");
  });

  it("symlinks existing darwin dotfiles into the fake home, skips missing ones", () => {
    const tmp = tempDir();
    const real = join(tmp, "realhome");
    mkdirSync(join(real, ".ssh"), { recursive: true });
    writeFileSync(join(real, ".gitconfig"), "[user]\n");
    const plan = planCursorIsolation(join(tmp, "profile"), "darwin");
    mkdirSync(plan.homeDir!, { recursive: true });
    for (let run = 0; run < 2; run++) {
      ensureCursorIsolatedHome(plan, real, "darwin");
      for (const name of [".gitconfig", ".ssh"]) assert.equal(readlinkSync(join(plan.homeDir!, name)), join(real, name));
    }
    assert.throws(() => lstatSync(join(plan.homeDir!, ".zshenv")));
  });

  it("links the user's XDG git config dir under the redirected config home on linux", async () => {
    const tmp = tempDir();
    const xdg = join(tmp, "xdg");
    mkdirSync(join(xdg, "git"), { recursive: true });
    const profile = join(tmp, "profile");
    await withEnv({ XDG_CONFIG_HOME: xdg }, () =>
      ensureCursorIsolatedHome(planCursorIsolation(profile, "linux"), join(tmp, "realhome"), "linux"),
    );
    assert.equal(readlinkSync(join(profile, "git")), join(xdg, "git"));
  });

  it("gives named cursor logins isolated file-store credentials and leaves unnamed ones shared", () => {
    const s = loginSandbox();
    const { authFile } = planCursorIsolation(join(s.paths.profilesDir, "cursor__work"));
    // Signing in again keeps it isolated.
    for (const args of [["cursor", "work"], ["cursor:work"]]) {
      s.login(...args);
      const work = s.registered("cursor:work");
      assert.equal(work.env["AGENT_CLI_CREDENTIAL_STORE"], "file");
      assert.equal(work.collector_options.auth_file, authFile);
    }
    s.login("cursor");
    const shared = s.registered("cursor:default");
    assert.equal(shared.env["AGENT_CLI_CREDENTIAL_STORE"], undefined);
    assert.equal(shared.collector_options.auth_file, undefined);
  });
});

describe("grok isolation", () => {
  it("writes Claude-format hooks under $GROK_HOME/hooks, however often it runs", () => {
    const home = join(tempDir(), "grok-home");
    ensureGrokProfileHooks(home, tempDir());
    const file = ensureGrokProfileHooks(home, tempDir());
    assert.equal(file, join(home, "hooks", "hungry-agents.json"));
    const { hooks } = JSON.parse(readFileSync(file, "utf8"));
    for (const event of ["PreToolUse", "PostToolUse", "Stop"]) {
      const [hook] = hooks[event][0].hooks;
      assert.equal(hook.type, "command");
      assert.match(hook.command, new RegExp(`--harness grok --event ${event}`));
    }
  });

  it("puts GROK_HOME and GROK_AUTH_PATH on the account and writes hooks at login", () => {
    const s = loginSandbox();
    s.login("grok", "work");
    const home = join(s.paths.profilesDir, "grok__work", "grok");
    const { env } = s.registered("grok:work");
    assert.equal(env["GROK_HOME"], home);
    assert.equal(env["GROK_AUTH_PATH"], join(home, "auth.json"));
    assert.ok(existsSync(join(home, "hooks", "hungry-agents.json")));
  });
});

describe("login --max-overage implies overage mode", () => {
  it("sets the paid-overflow budget at login and keeps account set consistent", () => {
    const s = loginSandbox();
    const limits = (id: string) => {
      const { included_only, max_overage_usd = null } = s.registered(id);
      return { included_only, max_overage_usd };
    };
    s.login("claude", "work", "--max-overage", "200");
    assert.deepEqual(limits("claude:work"), { included_only: false, max_overage_usd: 200 });
    s.login("claude:work", "--max-overage", "50");
    assert.deepEqual(limits("claude:work"), { included_only: false, max_overage_usd: 50 });

    // Zero means included quota only; `account set` follows the same rule back.
    s.login("claude", "strict", "--max-overage", "0");
    assert.deepEqual(limits("claude:strict"), { included_only: true, max_overage_usd: null });
    s.ok("account", "set", "claude:strict", "--max-overage", "25");
    assert.deepEqual(limits("claude:strict"), { included_only: false, max_overage_usd: 25 });

    for (const [args, message] of [
      [["--no-overage", "--max-overage", "10"], /Cannot pass both --no-overage and --max-overage/],
      [["--max-overage", "abc"], /non-negative dollar amount/],
    ] as const) {
      const res = s.cli("login", "claude", "personal", "--register-only", ...args);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, message);
    }
  });
});
