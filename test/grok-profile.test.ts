import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  ensureGrokProfileHooks,
  prepareSessionLaunchConfig,
} from "../src/shims/profile-setup.js";
import { DEFAULT_CONFIG_VALUES } from "../src/config/schema.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { resolveHungryPaths } from "../src/paths.js";
import { AccountSpec, LeaseRecord } from "../src/types.js";

function grokHarness(tmp: string): {
  paths: ReturnType<typeof resolveHungryPaths>;
  account: AccountSpec;
  lease: LeaseRecord;
} {
  const paths = resolveHungryPaths(
    {
      HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
      HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
      HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    },
    process.platform,
    tmp,
  );
  const account = buildDefaultAccountSpec({
    cli: "grok",
    name: "work",
    defaults: { ...DEFAULT_CONFIG_VALUES },
    paths,
  });
  const lease: LeaseRecord = {
    lease_id: "lease-test-1",
    parent_lease_id: null,
    account_id: account.id,
    cli: "grok",
    tier: "medium",
    model_id: "grok-4.7",
    billed_message_ids: [],
    pid: process.pid,
    host: "test",
    worktree_path: tmp,
    state: "ACTIVE",
    grace_remaining: 4,
    started_at_ms: Date.now(),
    heartbeat_at_ms: Date.now(),
    ended_at_ms: null,
    exit_code: null,
    estimated_cached_tokens: 0,
    handoff_path: null,
    handoff_claimed_by: null,
    turns: [],
  };
  return { paths, account, lease };
}

describe("ensureGrokProfileHooks", () => {
  it("writes Claude-format fuse hooks under $GROK_HOME/hooks and regenerates them", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-grok-hooks-"));
    try {
      const grokHome = join(tmp, "grok-home");
      const file = ensureGrokProfileHooks(grokHome, join(tmp, "data"));
      assert.equal(file, join(grokHome, "hooks", "hungry-agents.json"));

      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        hooks: Record<string, Array<{ matcher: string; hooks: Array<{ type: string; command: string; timeout: number }> }>>;
      };
      for (const event of ["PreToolUse", "PostToolUse", "Stop"]) {
        const entries = parsed.hooks[event];
        assert.ok(entries?.length, `${event} hook missing`);
        const cmd = entries[0]!.hooks[0]!;
        assert.equal(cmd.type, "command");
        assert.match(cmd.command, /--harness grok/);
        assert.match(cmd.command, new RegExp(`--event ${event}`));
      }

      // Regeneration is idempotent (same shape, no throw).
      ensureGrokProfileHooks(grokHome, join(tmp, "data"));
      assert.ok(existsSync(file));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("prepareSessionLaunchConfig (grok, unified CLI)", () => {
  it("isolates the session under GROK_HOME with per-profile hooks", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-grok-launch-"));
    try {
      const { paths, account, lease } = grokHarness(tmp);
      const profileDir = account.profile_dir!;
      const modelSpec = {
        model: "grok-4.7-high",
        role: "primary" as const,
        optimistic_turn_cost: 0.003,
      };

      const { env, finalArgv } = prepareSessionLaunchConfig({
        account,
        modelSpec,
        lease,
        handoffFilePath: join(tmp, "handoff.md"),
        userArgv: ["-p", "hi"],
        paths,
        baseEnv: {},
      });

      const grokHome = join(profileDir, "grok");
      assert.equal(env.GROK_HOME, grokHome);
      assert.equal(env.GROK_AUTH_PATH, join(grokHome, "auth.json"));
      assert.ok(
        existsSync(join(grokHome, "hooks", "hungry-agents.json")),
        "fuse hooks not written under $GROK_HOME/hooks",
      );
      // User-visibility flags still inject the isolated leader socket + model.
      assert.deepEqual(finalArgv.slice(0, 4), [
        "--leader-socket",
        join(profileDir, "leader.sock"),
        "--model",
        "grok-4.7-high",
      ]);
      assert.ok(finalArgv.includes("-p"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("respects a pre-set GROK_HOME from the account env", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-grok-launch-"));
    try {
      const { paths, account, lease } = grokHarness(tmp);
      const customHome = join(tmp, "custom-grok-home");
      const withEnv: AccountSpec = {
        ...account,
        env: { ...account.env, GROK_HOME: customHome },
      };

      const { env } = prepareSessionLaunchConfig({
        account: withEnv,
        modelSpec: { role: "primary", optimistic_turn_cost: 0 },
        lease,
        handoffFilePath: join(tmp, "handoff.md"),
        userArgv: ["-p", "hi"],
        paths,
        baseEnv: {},
      });

      assert.equal(env.GROK_HOME, customHome);
      assert.equal(env.GROK_AUTH_PATH, join(customHome, "auth.json"));
      assert.ok(existsSync(join(customHome, "hooks", "hungry-agents.json")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("login grok isolation (CLI)", () => {
  it("puts GROK_HOME and GROK_AUTH_PATH on the account and writes fuse hooks at login", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-grok-login-"));
    try {
      const env = {
        ...process.env,
        HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
        HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
        HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
      };
      const cliMjs = resolve("dist/cli.mjs");
      const run = spawnSync(
        process.execPath,
        [cliMjs, "login", "grok", "work", "--register-only"],
        { encoding: "utf8", env },
      );
      assert.equal(run.status, 0, run.stderr);

      const show = spawnSync(process.execPath, [cliMjs, "config", "show"], {
        encoding: "utf8",
        env,
      });
      assert.equal(show.status, 0, show.stderr);
      const parsed = JSON.parse(show.stdout) as {
        config: {
          accounts: Array<{
            id: string;
            env: Record<string, string>;
          }>;
        };
      };
      const acct = parsed.config.accounts.find((a) => a.id === "grok:work");
      assert.ok(acct, "grok:work not registered");
      const grokHome = join(tmp, "data", "profiles", "grok__work", "grok");
      assert.equal(acct!.env.GROK_HOME, grokHome);
      assert.equal(acct!.env.GROK_AUTH_PATH, join(grokHome, "auth.json"));
      assert.ok(
        existsSync(join(grokHome, "hooks", "hungry-agents.json")),
        "login did not write fuse hooks into the profile",
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});