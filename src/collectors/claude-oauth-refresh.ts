import { claudeConfigDir } from "../harness/account-home.js";
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expandTilde } from "../paths.js";
import type { AccountSpec } from "../types.js";
import { computeClaudeKeychainServiceName, readClaudeCredentialStore } from "./claude-credential-store.js";

/** Match Claude Code's pre-expiry refresh buffer. */
export const CLAUDE_OAUTH_REFRESH_BUFFER_MS = 5 * 60 * 1000;

const CLAUDE_CODE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

const CLAUDE_CODE_OAUTH_SCOPE =
  "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

const TOKEN_URL_PRIMARY = "https://platform.claude.com/v1/oauth/token";
const TOKEN_URL_LEGACY = "https://console.anthropic.com/v1/oauth/token";

const LOCK_RETRIES = 25;
const LOCK_WAIT_MS = 200;

interface ClaudeCredentialsBlob {
  claudeAiOauth?: {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
    scopes?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export function resolveClaudeConfigDir(account: AccountSpec, home: string = homedir()): string {
  return resolve(expandTilde(claudeConfigDir(account), home));
}

export function oauthNeedsRefresh(expiresAtMs: number | null, nowMs: number = Date.now()): boolean {
  return expiresAtMs !== null && expiresAtMs <= nowMs + CLAUDE_OAUTH_REFRESH_BUFFER_MS;
}

interface RefreshTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

export function mergeRefreshIntoBlob(
  blob: ClaudeCredentialsBlob,
  { access_token, refresh_token, expires_in, scope }: RefreshTokenResponse,
  nowMs: number = Date.now(),
): ClaudeCredentialsBlob {
  const lifetimeSec = typeof expires_in === "number" && expires_in > 0 ? expires_in : 3600;
  return {
    ...blob,
    claudeAiOauth: {
      ...blob.claudeAiOauth,
      accessToken: access_token,
      ...(refresh_token ? { refreshToken: refresh_token } : {}),
      expiresAt: nowMs + lifetimeSec * 1000,
      ...(scope ? { scopes: scope.split(/\s+/).filter(Boolean) } : {}),
    },
  };
}

async function postRefresh(tokenUrl: string, refreshToken: string, timeoutMs: number): Promise<Response> {
  return fetch(tokenUrl, {
    method: "POST",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json",
      "User-Agent": "axios/1.13.6",
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLAUDE_CODE_OAUTH_CLIENT_ID,
      scope: CLAUDE_CODE_OAUTH_SCOPE,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function requestNewToken(refreshToken: string, timeoutMs: number): Promise<RefreshTokenResponse> {
  let res = await postRefresh(TOKEN_URL_PRIMARY, refreshToken, timeoutMs).catch(() => null);
  // A 4xx is an answer about this token, so the old address would say the same.
  const refused = res !== null && res.status >= 400 && res.status < 500;
  if (!res?.ok && !refused) res = await postRefresh(TOKEN_URL_LEGACY, refreshToken, timeoutMs);
  if (!res?.ok) throw new Error(`OAuth refresh HTTP ${res?.status}`);
  const body = (await res.json()) as RefreshTokenResponse;
  if (!body.access_token) throw new Error("OAuth refresh response missing access_token");
  return body;
}

/** Write back to the store the credentials came from, so no second copy appears. */
export function persistClaudeCredentialsBlob(
  configDir: string,
  blob: ClaudeCredentialsBlob,
  store: "keychain" | "file",
  home: string = homedir(),
): void {
  const json = JSON.stringify(blob);
  if (store === "file") {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(configDir, ".credentials.json"), `${json}\n`, { mode: 0o600 });
    return;
  }
  execFileSync("security", [
    "add-generic-password",
    "-a",
    userInfo().username || "claude-code-user",
    "-s",
    computeClaudeKeychainServiceName(configDir, home),
    "-w",
    json,
    "-U",
  ]);
}

/** Two processes spending one refresh token would get the sign-in revoked. */
async function withRefreshLock(configDir: string, refresh: () => Promise<void>): Promise<void> {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const lockPath = join(configDir, ".credentials.refresh.lock");
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt++) {
    let fd: number;
    try {
      fd = openSync(lockPath, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      await delay(LOCK_WAIT_MS);
      continue;
    }
    try {
      return await refresh();
    } finally {
      closeSync(fd);
      rmSync(lockPath, { force: true });
    }
  }
  throw new Error("Timed out waiting for Claude OAuth refresh lock");
}

/** Refreshes a stored access token that is near expiry, or always with `force`. */
export async function ensureClaudeOAuthFresh(account: AccountSpec, opts: { force?: boolean } = {}): Promise<void> {
  const configDir = resolveClaudeConfigDir(account);
  await withRefreshLock(configDir, async () => {
    // Read under the lock: another process may have just refreshed it.
    const stored = readClaudeCredentialStore(configDir);
    if (!stored?.refreshable || (!opts.force && !oauthNeedsRefresh(stored.expiresAtMs))) return;
    if (!stored.text.trim().startsWith("{")) return;
    const blob = JSON.parse(stored.text) as ClaudeCredentialsBlob;
    const refreshToken = blob.claudeAiOauth?.refreshToken;
    if (!refreshToken) return;
    const fresh = await requestNewToken(refreshToken, account.collector_options.timeout_ms ?? 10000);
    persistClaudeCredentialsBlob(configDir, mergeRefreshIntoBlob(blob, fresh), stored.store);
  });
}
