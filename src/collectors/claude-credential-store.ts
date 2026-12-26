/**
 * Where one Claude profile's credentials live. On macOS Claude Code keeps them
 * in the Keychain, and `claude auth login` writes only there, so a
 * `.credentials.json` beside it may be an old copy holding a revoked token.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandTilde } from "../paths.js";

export function computeClaudeKeychainServiceName(
  claudeConfigDir: string | undefined,
  home: string = homedir(),
): string {
  const defaultDir = resolve(join(home, ".claude"));
  if (!claudeConfigDir) {
    return "Claude Code-credentials";
  }
  const resolved = resolve(expandTilde(claudeConfigDir, home));
  if (resolved === defaultDir) {
    return "Claude Code-credentials";
  }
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

export interface StoredClaudeCredentials {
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
  let unreadable = false;
  if (platform === "darwin") {
    const service = computeClaudeKeychainServiceName(configDir, home);
    const entry = keychain(service);
    if (entry === "unreadable") unreadable = true;
    else if (entry && hasToken(entry.text)) {
      return { text: entry.text, store: "keychain", source: `keychain:${service}`, refreshable: true };
    }
  }
  const file = join(configDir, ".credentials.json");
  if (existsSync(file)) {
    try {
      const text = readFileSync(file, "utf8");
      if (hasToken(text)) {
        return { text, store: "file", source: `file:${file}`, refreshable: !unreadable };
      }
    } catch {
      // unreadable file: no credentials
    }
  }
  return null;
}

function hasToken(text: string): boolean {
  try {
    const parsed = JSON.parse(text.trim()) as {
      claudeAiOauth?: { accessToken?: unknown };
      accessToken?: unknown;
    };
    const token = parsed?.claudeAiOauth?.accessToken ?? parsed?.accessToken;
    return typeof token === "string" && token.length > 0;
  } catch {
    return text.trim().startsWith("sk-ant-");
  }
}
