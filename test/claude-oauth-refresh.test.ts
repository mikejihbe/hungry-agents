import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveHungryPaths } from "../src/paths.js";
import { FsStateStore } from "../src/state/fs-store.js";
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

  it("writes credentials back to .credentials.json when that is where they came from", () => {
    const dir = mkdtempSync(join(tmpdir(), "ha-claude-cred-"));
    try {
      const blob = {
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-test",
          refreshToken: "rt-test",
          expiresAt: Date.now() + 3_600_000,
        },
      };
      persistClaudeCredentialsBlob(dir, blob, "file");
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

  const creds = (token: string) => JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "rt" } });
  const withFile = (run: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "ha-claude-cred-"));
    try {
      writeFileSync(join(dir, ".credentials.json"), creds("from-file"), { mode: 0o600 });
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("prefers the keychain on darwin: a sign-in updates only that, leaving the file stale", () => {
    withFile((dir) => {
      const read = readClaudeCredentialsFromConfigDir(dir, "darwin", dir, () => ({ text: creds("from-keychain") }));
      assert.equal(read.store, "keychain");
      assert.equal(read.blob?.claudeAiOauth?.accessToken, "from-keychain");
      assert.equal(read.refreshable, true);
    });
  });

  it("uses the file when the keychain has no entry", () => {
    withFile((dir) => {
      const read = readClaudeCredentialsFromConfigDir(dir, "darwin", dir, () => null);
      assert.equal(read.source, `file:${join(dir, ".credentials.json")}`);
      assert.equal(read.refreshable, true);
    });
  });

  it("never refreshes from the file when the keychain cannot be read", () => {
    withFile((dir) => {
      const read = readClaudeCredentialsFromConfigDir(dir, "darwin", dir, () => "unreadable");
      assert.equal(read.blob?.claudeAiOauth?.accessToken, "from-file");
      assert.equal(read.refreshable, false);
    });
  });
});

describe("signing in again", () => {
  it("drops the old auth error and probe cooldown, keeping good readings", () => {
    const root = mkdtempSync(join(tmpdir(), "ha-claude-relogin-"));
    try {
      const store = new FsStateStore(resolveHungryPaths({ HUNGRY_AGENTS_STATE_DIR: root }));
      const quote = { account_id: "claude:a", probed_at_ms: Date.now(), resets_at_ms: null, latency_ms: 0 };
      store.recordAccountQuotes("claude:a", [
        { ...quote, window_id: "5h", utilization: 0, status: "auth_err" },
        { ...quote, window_id: "7d", utilization: 0.4, status: "ok" },
      ]);
      store.recordAccountRateLimit("claude:a", { retry_after_ms: 3_600_000 });
      store.forgetAuthFailure("claude:a");
      assert.equal(store.getWindowQuote("claude:a", "5h"), null);
      assert.equal(store.getWindowQuote("claude:a", "7d")?.utilization, 0.4);
      assert.equal(store.getActiveAccountRateLimit("claude:a"), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
