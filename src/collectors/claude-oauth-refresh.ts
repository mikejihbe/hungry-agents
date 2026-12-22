import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { expandTilde } from "../paths.js";
import { AccountSpec } from "../types.js";
import {
  computeClaudeKeychainServiceName,
  extractClaudeCredentials,
  normalizeExpiresAtMs,
} from "./claude.js";

/** Match Claude Code's pre-expiry refresh buffer. */
export const CLAUDE_OAUTH_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export const CLAUDE_CODE_OAUTH_CLIENT_ID =
  "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

export const CLAUDE_CODE_OAUTH_SCOPE =
  "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

const TOKEN_URL_PRIMARY = "https://platform.claude.com/v1/oauth/token";
const TOKEN_URL_LEGACY = "https://console.anthropic.com/v1/oauth/token";

const LOCK_RETRIES = 25;
const LOCK_WAIT_MS = 200;

export interface ClaudeCredentialsBlob {
  claudeAiOauth?: {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
    refreshTokenExpiresAt?: number;
    scopes?: string[];
    [key: string]: unknown;
  };
  accessToken?: string;
  [key: string]: unknown;
}

export function resolveClaudeConfigDir(
  account: AccountSpec,
  home: string = homedir(),
): string {
  return resolve(
    expandTilde(
      account.env.CLAUDE_CONFIG_DIR ??
        account.profile_dir ??
        join(home, ".claude"),
      home,
    ),
  );
}

function parseCredentialsBlob(rawText: string): ClaudeCredentialsBlob | null {
  try {
    return JSON.parse(rawText.trim()) as ClaudeCredentialsBlob;
  } catch {
    return null;
  }
}

export function readClaudeCredentialsFromConfigDir(
  configDir: string,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): { blob: ClaudeCredentialsBlob | null; source: string } {
  const credFile = join(configDir, ".credentials.json");
  if (existsSync(credFile)) {
    try {
      const blob = parseCredentialsBlob(readFileSync(credFile, "utf8"));
      if (blob && extractClaudeCredentials(JSON.stringify(blob)).token) {
        return { blob, source: `file:${credFile}` };
      }
    } catch {
      // fall through
    }
  }

  if (platform === "darwin") {
    const service = computeClaudeKeychainServiceName(configDir, home);
    try {
      const stdout = execFileSync(
        "security",
        ["find-generic-password", "-s", service, "-w"],
        { encoding: "utf8", timeout: 4000 },
      );
      const blob = parseCredentialsBlob(stdout);
      if (blob && extractClaudeCredentials(JSON.stringify(blob)).token) {
        return { blob, source: `keychain:${service}` };
      }
    } catch {
      // missing keychain entry
    }
  }

  return { blob: null, source: `missing(${configDir})` };
}

export function oauthNeedsRefresh(
  expiresAtMs: number | null,
  nowMs: number = Date.now(),
): boolean {
  if (expiresAtMs === null) {
    return false;
  }
  return expiresAtMs <= nowMs + CLAUDE_OAUTH_REFRESH_BUFFER_MS;
}

export function mergeRefreshIntoBlob(
  blob: ClaudeCredentialsBlob,
  refreshBody: {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  },
  nowMs: number = Date.now(),
): ClaudeCredentialsBlob {
  const oauth = { ...(blob.claudeAiOauth ?? {}) };
  oauth.accessToken = refreshBody.access_token;
  if (
    typeof refreshBody.refresh_token === "string" &&
    refreshBody.refresh_token.length > 0
  ) {
    oauth.refreshToken = refreshBody.refresh_token;
  }
  const expiresIn =
    typeof refreshBody.expires_in === "number" && refreshBody.expires_in > 0
      ? refreshBody.expires_in
      : 3600;
  oauth.expiresAt = nowMs + expiresIn * 1000;
  if (typeof refreshBody.scope === "string" && refreshBody.scope.length > 0) {
    oauth.scopes = refreshBody.scope.split(/\s+/).filter(Boolean);
  }
  return { ...blob, claudeAiOauth: oauth };
}

interface RefreshTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

async function postRefresh(
  tokenUrl: string,
  refreshToken: string,
  timeoutMs: number,
): Promise<RefreshTokenResponse> {
  const res = await fetch(tokenUrl, {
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
  if (!res.ok) {
    const err = new Error(`OAuth refresh HTTP ${res.status}`);
    (err as Error & { httpStatus: number }).httpStatus = res.status;
    throw err;
  }
  return (await res.json()) as RefreshTokenResponse;
}

export async function refreshClaudeOAuthBlob(
  blob: ClaudeCredentialsBlob,
  opts: { timeoutMs?: number } = {},
): Promise<ClaudeCredentialsBlob> {
  const refreshToken = blob.claudeAiOauth?.refreshToken;
  if (typeof refreshToken !== "string" || refreshToken.length === 0) {
    throw new Error("No Claude OAuth refresh token in credential store");
  }
  const timeoutMs = opts.timeoutMs ?? 15000;
  let body: RefreshTokenResponse;
  try {
    body = await postRefresh(TOKEN_URL_PRIMARY, refreshToken, timeoutMs);
  } catch (primaryErr) {
    const status =
      primaryErr instanceof Error &&
      "httpStatus" in primaryErr &&
      typeof (primaryErr as { httpStatus?: number }).httpStatus === "number"
        ? (primaryErr as { httpStatus: number }).httpStatus
        : null;
    if (status !== null && status >= 400 && status < 500) {
      throw primaryErr;
    }
    body = await postRefresh(TOKEN_URL_LEGACY, refreshToken, timeoutMs);
  }
  if (typeof body.access_token !== "string" || body.access_token.length === 0) {
    throw new Error("OAuth refresh response missing access_token");
  }
  return mergeRefreshIntoBlob(blob, {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_in: body.expires_in,
    scope: body.scope,
  });
}

export function persistClaudeCredentialsBlob(
  configDir: string,
  blob: ClaudeCredentialsBlob,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const credFile = join(configDir, ".credentials.json");
  const json = `${JSON.stringify(blob)}\n`;
  writeFileSync(credFile, json, { mode: 0o600 });

  if (platform === "darwin") {
    const service = computeClaudeKeychainServiceName(configDir, home);
    const account = userInfo().username || "claude-code-user";
    execFileSync("security", [
      "add-generic-password",
      "-a",
      account,
      "-s",
      service,
      "-w",
      json.trimEnd(),
      "-U",
    ]);
  }
}

async function withRefreshLock<T>(
  configDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const lockPath = join(configDir, ".credentials.refresh.lock");
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        return await fn();
      } finally {
        closeSync(fd);
        try {
          unlinkSync(lockPath);
        } catch {
          // stale lock handled on next run
        }
      }
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err
          ? String((err as NodeJS.ErrnoException).code)
          : "";
      if (code !== "EEXIST") {
        throw err;
      }
      await new Promise((r) => setTimeout(r, LOCK_WAIT_MS));
    }
  }
  throw new Error("Timed out waiting for Claude OAuth refresh lock");
}

export interface EnsureClaudeOAuthFreshResult {
  refreshed: boolean;
  expiresAtMs: number | null;
}

/**
 * Refresh Claude OAuth access tokens when near expiry (or after a stale read).
 * Skips accounts using CLAUDE_CODE_OAUTH_TOKEN env override (no refresh token flow).
 */
export async function ensureClaudeOAuthFresh(
  account: AccountSpec,
  opts: { force?: boolean; nowMs?: number } = {},
): Promise<EnsureClaudeOAuthFreshResult> {
  const envToken =
    account.env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (envToken && extractClaudeCredentials(envToken).token) {
    return {
      refreshed: false,
      expiresAtMs: extractClaudeCredentials(envToken).expiresAtMs,
    };
  }

  const home = homedir();
  const configDir = resolveClaudeConfigDir(account, home);
  const timeoutMs = account.collector_options.timeout_ms ?? 10000;
  const nowMs = opts.nowMs ?? Date.now();

  const runRefresh = async (): Promise<EnsureClaudeOAuthFreshResult> => {
    const { blob } = readClaudeCredentialsFromConfigDir(configDir);
    if (!blob) {
      return { refreshed: false, expiresAtMs: null };
    }
    const { expiresAtMs } = extractClaudeCredentials(JSON.stringify(blob));
    if (!opts.force && !oauthNeedsRefresh(expiresAtMs, nowMs)) {
      return { refreshed: false, expiresAtMs };
    }
    const refreshToken = blob.claudeAiOauth?.refreshToken;
    if (typeof refreshToken !== "string" || refreshToken.length === 0) {
      return { refreshed: false, expiresAtMs };
    }
    const updated = await refreshClaudeOAuthBlob(blob, { timeoutMs });
    persistClaudeCredentialsBlob(configDir, updated);
    const newExpires = normalizeExpiresAtMs(updated.claudeAiOauth?.expiresAt);
    return { refreshed: true, expiresAtMs: newExpires };
  };

  return await withRefreshLock(configDir, runRefresh);
}