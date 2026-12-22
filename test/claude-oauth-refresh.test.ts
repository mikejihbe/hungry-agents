import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  CLAUDE_OAUTH_REFRESH_BUFFER_MS,
  mergeRefreshIntoBlob,
  oauthNeedsRefresh,
  persistClaudeCredentialsBlob,
  readClaudeCredentialsFromConfigDir,
} from "../src/collectors/claude-oauth-refresh.js";

describe("Claude OAuth refresh helpers", () => {
  it("oauthNeedsRefresh respects the 5-minute buffer", () => {
    const now = 1_000_000;
    assert.equal(oauthNeedsRefresh(null, now), false);
    assert.equal(
      oauthNeedsRefresh(now + CLAUDE_OAUTH_REFRESH_BUFFER_MS + 1, now),
      false,
    );
    assert.equal(
      oauthNeedsRefresh(now + CLAUDE_OAUTH_REFRESH_BUFFER_MS, now),
      true,
    );
    assert.equal(oauthNeedsRefresh(now - 1, now), true);
  });

  it("mergeRefreshIntoBlob rotates tokens and preserves other fields", () => {
    const now = 1_700_000_000_000;
    const merged = mergeRefreshIntoBlob(
      {
        claudeAiOauth: {
          accessToken: "old",
          refreshToken: "rt-old",
          subscriptionType: "max",
        },
      },
      {
        access_token: "new-access",
        refresh_token: "rt-new",
        expires_in: 3600,
        scope: "user:profile user:inference",
      },
      now,
    );
    assert.equal(merged.claudeAiOauth?.accessToken, "new-access");
    assert.equal(merged.claudeAiOauth?.refreshToken, "rt-new");
    assert.equal(merged.claudeAiOauth?.subscriptionType, "max");
    assert.equal(merged.claudeAiOauth?.expiresAt, now + 3_600_000);
    assert.deepEqual(merged.claudeAiOauth?.scopes, [
      "user:profile",
      "user:inference",
    ]);
  });

  it("persists credentials to profile .credentials.json on linux", () => {
    const dir = mkdtempSync(join(tmpdir(), "ha-claude-cred-"));
    try {
      const blob = {
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-test",
          refreshToken: "rt-test",
          expiresAt: Date.now() + 3_600_000,
        },
      };
      persistClaudeCredentialsBlob(dir, blob, "linux");
      const read = readClaudeCredentialsFromConfigDir(dir, "linux");
      assert.equal(read.blob?.claudeAiOauth?.accessToken, "sk-ant-oat01-test");
      const onDisk = JSON.parse(
        readFileSync(join(dir, ".credentials.json"), "utf8"),
      ) as { claudeAiOauth?: { refreshToken?: string } };
      assert.equal(onDisk.claudeAiOauth?.refreshToken, "rt-test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers .credentials.json over keychain on darwin when both exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "ha-claude-cred-"));
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: { accessToken: "from-file", refreshToken: "rt" },
        }),
        { mode: 0o600 },
      );
      const read = readClaudeCredentialsFromConfigDir(dir, "darwin");
      assert.equal(read.source, `file:${join(dir, ".credentials.json")}`);
      assert.equal(read.blob?.claudeAiOauth?.accessToken, "from-file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});