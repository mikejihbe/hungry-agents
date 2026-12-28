/**
 * Where one Claude profile's credentials live. On macOS Claude Code keeps them
 * in the Keychain, and `claude auth login` writes only there, so a
 * `.credentials.json` beside it may be an old copy holding a revoked token.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandTilde } from "../paths.js";

export function computeClaudeKeychainServiceName(
  claudeConfigDir: string | undefined,
  home: string = homedir(),
): string {
  const defaultDir = resolve(join(home, ".claude"));
  const resolved = claudeConfigDir ? resolve(expandTilde(claudeConfigDir, home)) : defaultDir;
  if (resolved === defaultDir) return "Claude Code-credentials";
  const suffix = createHash("sha256").update(resolved).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${suffix}`;
}

/** The entry's text, null when there is none, or "unreadable" (locked, sandboxed). */
export type KeychainReader = (service: string) => { text: string } | null | "unreadable";

const readKeychain: KeychainReader = (service) => {
  try {
    return {
      text: execFileSync("security", ["find-generic-password", "-s", service, "-w"], {
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    };
  } catch (err) {
    // 44 is errSecItemNotFound.
    return (err as { status?: number }).status === 44 ? null : "unreadable";
  }
};

function security(...args: string[]): boolean {
  try {
    execFileSync("security", args, { timeout: 4000, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Asks for the entry, not its secret, so macOS shows no prompt. */
export const hasKeychainEntry = (service: string) => security("find-generic-password", "-s", service);
export const deleteKeychainEntry = (service: string) => security("delete-generic-password", "-s", service);

export interface ClaudeCredentials {
  token: string | null;
  expiresAtMs: number | null;
}

/** Reads Claude Code's credentials JSON, or a bare `sk-ant-` token. */
export function extractClaudeCredentials(rawText: string): ClaudeCredentials {
  const text = rawText.trim();
  try {
    const parsed = JSON.parse(text) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
      accessToken?: unknown;
    };
    const token = parsed?.claudeAiOauth?.accessToken ?? parsed?.accessToken;
    const expiresAt = parsed?.claudeAiOauth?.expiresAt;
    const validExpiry = typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0;
    return {
      token: typeof token === "string" && token ? token : null,
      // Claude Code writes milliseconds; tolerate seconds just in case.
      expiresAtMs: !validExpiry ? null : expiresAt < 1e12 ? expiresAt * 1000 : expiresAt,
    };
  } catch {
    return { token: text.startsWith("sk-ant-") ? text : null, expiresAtMs: null };
  }
}

export interface StoredClaudeCredentials extends ClaudeCredentials {
  text: string;
  store: "keychain" | "file";
  source: string;
  /**
   * False when the Keychain could not be read: the file may then be stale, and
   * spending a superseded refresh token can get the whole sign-in revoked.
   */
  refreshable: boolean;
}

export function readClaudeCredentialStore(
  configDir: string,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  keychain: KeychainReader = readKeychain,
): StoredClaudeCredentials | null {
  let refreshable = true;
  if (platform === "darwin") {
    const service = computeClaudeKeychainServiceName(configDir, home);
    const entry = keychain(service);
    if (entry === "unreadable") {
      refreshable = false;
    } else if (entry) {
      const found = extractClaudeCredentials(entry.text);
      if (found.token) return { ...found, text: entry.text, store: "keychain", source: `keychain:${service}`, refreshable };
    }
  }
  const file = join(configDir, ".credentials.json");
  try {
    const text = readFileSync(file, "utf8");
    const found = extractClaudeCredentials(text);
    if (found.token) return { ...found, text, store: "file", source: `file:${file}`, refreshable };
  } catch {
    // missing or unreadable file: no credentials
  }
  return null;
}
