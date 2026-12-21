import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  CURSOR_CREDENTIAL_STORE_ENV,
  CURSOR_FILE_CREDENTIAL_STORE,
  ensureCursorIsolatedHome,
  isCursorFileStoreAccount,
  planCursorIsolation,
} from "../src/shims/cursor-isolation.js";
import { DEFAULT_CONFIG_VALUES } from "../src/config/schema.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { resolveHungryPaths } from "../src/paths.js";

describe("planCursorIsolation", () => {
  it("redirects HOME into the profile on darwin and pins XDG inside it", () => {
    const plan = planCursorIsolation("/tmp/p", "darwin");
    assert.equal(plan.env[CURSOR_CREDENTIAL_STORE_ENV], CURSOR_FILE_CREDENTIAL_STORE);
    assert.equal(plan.env.HOME, join("/tmp/p", "home"));
    assert.equal(plan.env.XDG_CONFIG_HOME, join("/tmp/p", "home", ".config"));
    assert.equal(plan.authFile, join("/tmp/p", "home", ".cursor", "auth.json"));
    assert.equal(plan.homeDir, join("/tmp/p", "home"));
  });

  it("redirects XDG_CONFIG_HOME on linux and keeps the real home", () => {
    const plan = planCursorIsolation("/tmp/p", "linux");
    assert.equal(plan.env[CURSOR_CREDENTIAL_STORE_ENV], CURSOR_FILE_CREDENTIAL_STORE);
    assert.equal(plan.env.XDG_CONFIG_HOME, "/tmp/p");
    assert.equal(plan.env.HOME, undefined);
    assert.equal(plan.env.CURSOR_DATA_DIR, join("/tmp/p", "data"));
    assert.equal(plan.authFile, join("/tmp/p", "cursor", "auth.json"));
    assert.equal(plan.homeDir, null);
  });

  it("redirects APPDATA on windows", () => {
    const plan = planCursorIsolation("/tmp/p", "win32");
    assert.equal(plan.env[CURSOR_CREDENTIAL_STORE_ENV], CURSOR_FILE_CREDENTIAL_STORE);
    assert.equal(plan.env.APPDATA, "/tmp/p");
    assert.equal(plan.authFile, join("/tmp/p", "Cursor", "auth.json"));
    assert.equal(plan.homeDir, null);
  });
});

describe("ensureCursorIsolatedHome", () => {
  it("symlinks existing darwin dotfiles into the fake home, skips missing ones", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-cursor-iso-"));
    try {
      const realHome = join(tmp, "realhome");
      const profileDir = join(tmp, "profile");
      mkdirSync(realHome, { recursive: true });
      mkdirSync(join(realHome, ".ssh"), { recursive: true });
      writeFileSync(join(realHome, ".gitconfig"), "[user]\n");

      const plan = planCursorIsolation(profileDir, "darwin");
      mkdirSync(plan.homeDir!, { recursive: true });
      ensureCursorIsolatedHome(plan, realHome, "darwin");

      assert.equal(
        readlinkSync(join(plan.homeDir!, ".gitconfig")),
        join(realHome, ".gitconfig"),
      );
      assert.equal(
        readlinkSync(join(plan.homeDir!, ".ssh")),
        join(realHome, ".ssh"),
      );
      // Missing dotfiles are not linked.
      assert.throws(() => lstatSync(join(plan.homeDir!, ".zshenv")));

      // Idempotent: a second run neither throws nor clobbers.
      ensureCursorIsolatedHome(plan, realHome, "darwin");
      assert.equal(
        readlinkSync(join(plan.homeDir!, ".gitconfig")),
        join(realHome, ".gitconfig"),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("links the user's XDG git config dir under the redirected config home on linux", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-cursor-iso-"));
    const prevXdg = process.env.XDG_CONFIG_HOME;
    try {
      const realXdg = join(tmp, "xdg");
      mkdirSync(join(realXdg, "git"), { recursive: true });
      process.env.XDG_CONFIG_HOME = realXdg;

      const profileDir = join(tmp, "profile");
      const plan = planCursorIsolation(profileDir, "linux");
      ensureCursorIsolatedHome(plan, join(tmp, "realhome"), "linux");

      assert.equal(
        readlinkSync(join(profileDir, "git")),
        join(realXdg, "git"),
      );
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("isCursorFileStoreAccount", () => {
  it("detects isolated cursor accounts by the credential-store env marker", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-cursor-iso-"));
    try {
      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
          HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
          HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
        },
        "darwin",
        tmp,
      );
      const base = buildDefaultAccountSpec({
        cli: "cursor",
        name: "work",
        defaults: { ...DEFAULT_CONFIG_VALUES },
        paths,
      });
      assert.equal(isCursorFileStoreAccount(base), false);

      const plan = planCursorIsolation(base.profile_dir!);
      const isolated = {
        ...base,
        env: { ...base.env, ...plan.env },
        collector_options: { ...base.collector_options, auth_file: plan.authFile },
      };
      assert.equal(isCursorFileStoreAccount(isolated), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

interface AccountRow {
  id: string;
  env: Record<string, string>;
  collector_options: { auth_file?: string };
}

describe("login cursor isolation (CLI)", () => {
  it("gives named cursor logins isolated file-store credentials and leaves unnamed ones shared", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-cursor-login-"));
    try {
      const env = {
        ...process.env,
        HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
        HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
        HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
      };
      const cliMjs = resolve("dist/cli.mjs");
      const runCli = (...cliArgs: string[]) =>
        spawnSync(process.execPath, [cliMjs, ...cliArgs], {
          encoding: "utf8",
          env,
        });
      const account = (id: string): AccountRow => {
        const run = runCli("config", "show");
        assert.equal(run.status, 0, run.stderr);
        const parsed = JSON.parse(run.stdout) as {
          config: { accounts: AccountRow[] };
        };
        const found = parsed.config.accounts.find((a) => a.id === id);
        assert.ok(found, `account ${id} not found in config`);
        return found;
      };

      const named = runCli("login", "cursor", "work", "--register-only");
      assert.equal(named.status, 0, named.stderr);
      const plan = planCursorIsolation(
        join(tmp, "data", "profiles", "cursor__work"),
      );
      const work = account("cursor:work");
      assert.equal(work.env[CURSOR_CREDENTIAL_STORE_ENV], CURSOR_FILE_CREDENTIAL_STORE);
      assert.equal(work.collector_options.auth_file, plan.authFile);

      // Unnamed login keeps the machine-wide sign-in: no isolation env, no auth_file.
      const shared = runCli("login", "cursor", "--register-only");
      assert.equal(shared.status, 0, shared.stderr);
      const def = account("cursor:default");
      assert.equal(def.env[CURSOR_CREDENTIAL_STORE_ENV], undefined);
      assert.equal(def.collector_options.auth_file, undefined);

      // Re-login to the named account stays isolated.
      const relogin = runCli("login", "cursor:work", "--register-only");
      assert.equal(relogin.status, 0, relogin.stderr);
      const workAgain = account("cursor:work");
      assert.equal(
        workAgain.env[CURSOR_CREDENTIAL_STORE_ENV],
        CURSOR_FILE_CREDENTIAL_STORE,
      );
      assert.equal(workAgain.collector_options.auth_file, plan.authFile);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});