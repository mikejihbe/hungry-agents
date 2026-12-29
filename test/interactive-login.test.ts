import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  claudeProfileCredentialsChanged,
  runInteractiveLogin,
  snapshotClaudeProfileCredentials,
} from "../src/cli/interactive-login.js";
import { tempDir, writeJson } from "./helpers.js";

/** Polls too rarely to interrupt a script that exits by itself, unless told otherwise. */
const login = (script: string, signedIn?: boolean, pollIntervalMs = 2_000) =>
  runInteractiveLogin({
    bin: process.platform === "win32" ? "sh" : "/bin/sh",
    args: ["-c", script],
    env: process.env,
    ...(signedIn === undefined ? {} : { detectSuccess: async () => signedIn, pollIntervalMs, detectTimeoutMs: 5000 }),
  });

describe("runInteractiveLogin", () => {
  it("closes a child that stays interactive once auth is detected", { timeout: 10_000 }, async () => {
    const res = await login("exec sleep 60", true, 50);
    assert.deepEqual([res.success, res.authDetected], [true, true]);
  });

  for (const [name, script, signedIn, success, exitCode] of [
    ["treats a clean exit as success without consulting detectSuccess", "exit 0", false, true, 0],
    ["reports success when auth was detected but the child exited non-zero", "exit 3", true, true, 3],
    ["propagates failure when the child exits non-zero without detected auth", "exit 7", false, false, 7],
    ["waits for a plain child exit when no detector is provided", "exit 0", undefined, true, 0],
  ] as const) {
    it(name, async () => {
      const res = await login(script, signedIn);
      assert.deepEqual([res.success, res.exitCode, Boolean(res.authDetected)], [success, exitCode, signedIn ?? false]);
    });
  }
});

describe("claude profile credential snapshots", () => {
  // Naming linux keeps these off the macOS Keychain.
  const signIn = (profile: string, accessToken: string) =>
    writeJson(join(profile, ".credentials.json"), { claudeAiOauth: { accessToken } });
  const snapshot = (profile: string) => snapshotClaudeProfileCredentials(profile, "linux");

  it("reads a profile's .credentials.json and ignores other profiles", async () => {
    const tmp = tempDir();
    signIn(join(tmp, "profile"), "sk-ant-oat-test");
    assert.match((await snapshot(join(tmp, "profile"))) ?? "", /sk-ant-oat-test/);
    assert.equal(await snapshot(join(tmp, "other")), null);
  });

  it("detects credential changes since a snapshot", async () => {
    const profile = join(tempDir(), "profile");
    const changedSince = (before: string | null) => claudeProfileCredentialsChanged(before, profile, "linux");
    assert.equal(await changedSince(null), false);
    signIn(profile, "sk-ant-oat-new");
    assert.equal(await changedSince(null), true);
    const before = await snapshot(profile);
    assert.equal(await changedSince(before), false);
    signIn(profile, "sk-ant-oat-refreshed");
    assert.equal(await changedSince(before), true);
  });
});
