import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  CLAUDE_OAUTH_REFRESH_BUFFER_MS,
  mergeRefreshIntoBlob,
  oauthNeedsRefresh,
  persistClaudeCredentialsBlob,
} from "../src/collectors/claude-oauth-refresh.js";
import { readClaudeCredentialStore } from "../src/collectors/claude-credential-store.js";
import { sandbox, tempDir } from "./helpers.js";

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
    assert.equal(merged.claudeAiOauth?.["subscriptionType"], "max");
    assert.equal(merged.claudeAiOauth?.expiresAt, now + 3_600_000);
    assert.deepEqual(merged.claudeAiOauth?.scopes, [
      "user:profile",
      "user:inference",
    ]);
  });

  const creds = (accessToken: string) => ({ claudeAiOauth: { accessToken, refreshToken: "rt" } });
  const profileWithFile = () => {
    const dir = tempDir();
    persistClaudeCredentialsBlob(dir, creds("from-file"), "file");
    return dir;
  };

  it("writes credentials back to .credentials.json when that is where they came from", () => {
    const dir = profileWithFile();
    assert.equal(readClaudeCredentialStore(dir, "linux")?.token, "from-file");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8")), creds("from-file"));
  });

  // A sign-in on macOS updates only the keychain, leaving the file stale.
  for (const [name, keychain, token, refreshable] of [
    ["prefers the keychain on darwin", { text: JSON.stringify(creds("from-keychain")) }, "from-keychain", true],
    ["uses the file when the keychain has no entry", null, "from-file", true],
    ["never refreshes from the file when the keychain cannot be read", "unreadable", "from-file", false],
  ] as const) {
    it(name, () => {
      const dir = profileWithFile();
      const read = readClaudeCredentialStore(dir, "darwin", dir, () => keychain);
      assert.deepEqual([read?.token, read?.refreshable], [token, refreshable]);
      assert.equal(read?.store, token === "from-keychain" ? "keychain" : "file");
    });
  }
});

describe("signing in again", () => {
  it("drops the old auth error and probe cooldown, keeping good readings", () => {
    const { store, quota } = sandbox();
    quota("claude:a", { "5h": [0, null] }, { status: "auth_err" });
    quota("claude:a", { "7d": [0.4, null] });
    store.recordAccountRateLimit("claude:a", { retry_after_ms: 3_600_000 });
    store.forgetAuthFailure("claude:a");
    assert.equal(store.getWindowQuote("claude:a", "5h"), null);
    assert.equal(store.getWindowQuote("claude:a", "7d")?.utilization, 0.4);
    assert.equal(store.getActiveAccountRateLimit("claude:a"), null);
  });
});
