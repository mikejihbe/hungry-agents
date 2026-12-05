import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  claudeProfileCredentialsChanged,
  runInteractiveLogin,
  snapshotClaudeProfileCredentials,
} from "../src/cli/interactive-login.js";

function sh(script: string): { bin: string; args: string[] } {
  return { bin: "/bin/sh", args: ["-c", script] };
}

describe("runInteractiveLogin", () => {
  it("closes a child that stays interactive once auth is detected", async () => {
    const { bin, args } = sh("exec sleep 60");
    const started = Date.now();
    const result = await runInteractiveLogin({
      bin,
      args,
      env: process.env,
      detectSuccess: async () => true,
      pollIntervalMs: 50,
      detectTimeoutMs: 5000,
    });
    assert.equal(result.success, true);
    assert.equal(result.authDetected, true);
    assert.ok(
      Date.now() - started < 10_000,
      "runner should terminate the interactive child instead of waiting",
    );
  });

  it("treats a clean exit as success without consulting detectSuccess", async () => {
    const { bin, args } = sh("exit 0");
    const result = await runInteractiveLogin({
      bin,
      args,
      env: process.env,
      detectSuccess: async () => false,
      pollIntervalMs: 50,
      detectTimeoutMs: 5000,
    });
    assert.equal(result.success, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.authDetected, false);
  });

  it("reports success when auth was detected but the child exited non-zero", async () => {
    const { bin, args } = sh("exit 3");
    const result = await runInteractiveLogin({
      bin,
      args,
      env: process.env,
      detectSuccess: async () => true,
      pollIntervalMs: 50,
      detectTimeoutMs: 5000,
    });
    assert.equal(result.success, true);
    assert.equal(result.authDetected, true);
    assert.equal(result.exitCode, 3);
  });

  it("propagates failure when the child exits non-zero without detected auth", async () => {
    const { bin, args } = sh("exit 7");
    const result = await runInteractiveLogin({
      bin,
      args,
      env: process.env,
      detectSuccess: async () => false,
      pollIntervalMs: 50,
      detectTimeoutMs: 5000,
    });
    assert.equal(result.success, false);
    assert.equal(result.exitCode, 7);
    assert.equal(result.authDetected, false);
  });

  it("waits for a plain child exit when no detector is provided", async () => {
    const { bin, args } = sh("exit 0");
    const result = await runInteractiveLogin({
      bin,
      args,
      env: process.env,
    });
    assert.equal(result.success, true);
    assert.equal(result.exitCode, 0);
  });
});

describe("claude profile credential snapshots", () => {
  it("reads a profile .credentials.json and ignores other profiles", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-creds-"));
    try {
      const profileDir = join(tmp, "profile");
      const otherDir = join(tmp, "other");
      mkdirSync(profileDir, { recursive: true });
      mkdirSync(otherDir, { recursive: true });
      // Linux platform keeps the snapshot off the macOS Keychain path.
      assert.equal(
        await snapshotClaudeProfileCredentials(profileDir, "linux"),
        null,
      );
      writeFileSync(
        join(profileDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-test" } }),
      );
      const snap = await snapshotClaudeProfileCredentials(profileDir, "linux");
      assert.ok(snap && snap.includes("sk-ant-oat-test"));
      assert.equal(
        await snapshotClaudeProfileCredentials(otherDir, "linux"),
        null,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects credential changes since a snapshot", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-creds-changed-"));
    try {
      const profileDir = join(tmp, "profile");
      const before = await claudeProfileCredentialsChanged(
        null,
        profileDir,
        "linux",
      );
      assert.equal(before, false);
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(
        join(profileDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-new" } }),
      );
      const beforeSnap = await snapshotClaudeProfileCredentials(
        profileDir,
        "linux",
      );
      assert.ok(beforeSnap);
      // Unchanged credentials => not a new login.
      assert.equal(
        await claudeProfileCredentialsChanged(beforeSnap, profileDir, "linux"),
        false,
      );
      // Re-auth with a fresh token => changed.
      writeFileSync(
        join(profileDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: { accessToken: "sk-ant-oat-refreshed" },
        }),
      );
      assert.equal(
        await claudeProfileCredentialsChanged(beforeSnap, profileDir, "linux"),
        true,
      );
      // Fresh profile (no prior snapshot) => appearance counts as changed.
      assert.equal(
        await claudeProfileCredentialsChanged(null, profileDir, "linux"),
        true,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});