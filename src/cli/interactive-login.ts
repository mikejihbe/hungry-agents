import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  computeClaudeKeychainServiceName,
  extractClaudeCredentialToken,
} from "../collectors/claude.js";

const execFileAsync = promisify(execFile);

const POLL_INTERVAL_MS = 2000;
const DETECT_TIMEOUT_MS = 15 * 60 * 1000;
const KILL_GRACE_MS = 3000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Captures the OAuth credential payload (raw JSON/text) for one isolated
 * Claude profile, or null when the profile has no credentials yet.
 *
 * Checks the profile's `.credentials.json` first, then the profile-scoped
 * macOS Keychain entry that Claude Code writes for non-default
 * CLAUDE_CONFIG_DIR values (see computeClaudeKeychainServiceName). The
 * default profile's Keychain entry is never consulted, so results reflect
 * this profile only.
 */
export async function snapshotClaudeProfileCredentials(
  profileDir: string,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<string | null> {
  const credFile = join(profileDir, ".credentials.json");
  if (existsSync(credFile)) {
    try {
      const raw = readFileSync(credFile, "utf8");
      if (extractClaudeCredentialToken(raw)) return raw;
    } catch {
      // Unreadable/invalid file; fall through to the Keychain check.
    }
  }
  if (platform === "darwin") {
    const service = computeClaudeKeychainServiceName(profileDir, home);
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", service, "-w"],
        { timeout: 4000 },
      );
      if (extractClaudeCredentialToken(stdout)) return stdout;
    } catch {
      // No Keychain entry for this profile.
    }
  }
  return null;
}

/**
 * True when the profile gained or changed credentials since `before` was
 * snapshotted (used to tell a fresh login from a re-auth of an existing
 * profile whose credentials were already on disk).
 */
export async function claudeProfileCredentialsChanged(
  before: string | null,
  profileDir: string,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<boolean> {
  const now = await snapshotClaudeProfileCredentials(profileDir, platform, home);
  return now !== null && now !== before;
}

export interface RunInteractiveLoginOptions {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Working directory for the child; keeps auth sessions out of user repos. */
  cwd?: string;
  /**
   * Optional out-of-band success probe, polled while the child is alive.
   * Some upstream CLIs (e.g. `claude login`) hand off to an interactive
   * session after authentication instead of exiting; when this returns true
   * the runner terminates the child so the caller is not left sitting in a
   * terminal it did not ask for.
   */
  detectSuccess?: () => Promise<boolean>;
  pollIntervalMs?: number;
  detectTimeoutMs?: number;
}

export interface InteractiveLoginResult {
  exitCode: number;
  /** True when the login is considered successful (clean exit or auth detected). */
  success: boolean;
  /** True when success was established via detectSuccess rather than exit code 0. */
  authDetected: boolean;
}

/**
 * Spawns an interactive upstream login with inherited stdio and waits for
 * completion. Without `detectSuccess` this behaves like a plain
 * spawn-and-wait. With it, the runner polls for authentication completion
 * and, once detected, closes the interactive session (SIGTERM, then SIGKILL
 * after a grace period) and reports success even if the child's exit code
 * is non-zero — including when the user interrupts a session that had
 * already authenticated.
 */
export async function runInteractiveLogin(
  opts: RunInteractiveLoginOptions,
): Promise<InteractiveLoginResult> {
  const pollIntervalMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS;
  const detectTimeoutMs = opts.detectTimeoutMs ?? DETECT_TIMEOUT_MS;

  const child = spawn(opts.bin, opts.args, {
    stdio: "inherit",
    env: opts.env,
    cwd: opts.cwd,
  });

  let closed = false;
  let closeCode: number | null = null;
  const closedPromise = new Promise<void>((resolve) => {
    child.on("close", (code) => {
      closed = true;
      closeCode = code;
      resolve();
    });
    child.on("error", () => {
      closed = true;
      closeCode = 1;
      resolve();
    });
  });

  let authDetected = false;
  if (opts.detectSuccess) {
    const deadline = Date.now() + detectTimeoutMs;
    while (!closed && Date.now() < deadline) {
      await delay(pollIntervalMs);
      if (closed) break;
      let detected = false;
      try {
        detected = await opts.detectSuccess();
      } catch {
        detected = false;
      }
      if (!detected) continue;
      authDetected = true;
      process.stderr.write(
        "Login detected; closing interactive session and finishing registration.\n",
      );
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      await Promise.race([
        closedPromise,
        delay(KILL_GRACE_MS + 250).then(() => "grace-elapsed"),
      ]);
      clearTimeout(killTimer);
      break;
    }
  }

  if (!closed) {
    await closedPromise;
  }

  // Read through a cast: TypeScript narrows closeCode to `null` here because
  // the assignments happen inside event callbacks it does not track.
  const exitCode: number = (closeCode as number | null) ?? 1;
  if (exitCode === 0) {
    return { exitCode, success: true, authDetected };
  }
  if (authDetected) {
    return { exitCode, success: true, authDetected };
  }
  if (opts.detectSuccess) {
    // Final out-of-band check: the child may have exited (e.g. the user
    // interrupted it) after authentication had already completed.
    let detected = false;
    try {
      detected = await opts.detectSuccess();
    } catch {
      detected = false;
    }
    if (detected) {
      return { exitCode, success: true, authDetected: true };
    }
  }
  return { exitCode, success: false, authDetected: false };
}