import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { readClaudeCredentialStore } from "../collectors/claude-credential-store.js";
import { commandFor } from "../harness/find-binary.js";

const POLL_INTERVAL_MS = 2000;
const DETECT_TIMEOUT_MS = 15 * 60 * 1000;
const KILL_GRACE_MS = 3000;

/**
 * Captures the OAuth credential payload (raw JSON/text) for one isolated
 * Claude profile, or null when the profile has no credentials yet. Only this
 * profile's stores are consulted, never the default profile's.
 */
export async function snapshotClaudeProfileCredentials(
  profileDir: string,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<string | null> {
  return readClaudeCredentialStore(profileDir, platform, home)?.text ?? null;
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

interface RunInteractiveLoginOptions {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Working directory for the child; keeps auth sessions out of user repos. */
  cwd?: string | undefined;
  /**
   * Optional out-of-band success probe, polled while the child is alive.
   * Some upstream CLIs (e.g. `claude login`) hand off to an interactive
   * session after authentication instead of exiting; when this returns true
   * the runner terminates the child so the caller is not left sitting in a
   * terminal it did not ask for.
   */
  detectSuccess?: (() => Promise<boolean>) | undefined;
  pollIntervalMs?: number;
  detectTimeoutMs?: number;
}

interface InteractiveLoginResult {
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
export async function runInteractiveLogin(opts: RunInteractiveLoginOptions): Promise<InteractiveLoginResult> {
  const { pollIntervalMs = POLL_INTERVAL_MS, detectTimeoutMs = DETECT_TIMEOUT_MS } = opts;
  const child = spawn(...commandFor(opts.bin, opts.args), { stdio: "inherit", env: opts.env, cwd: opts.cwd });
  let running = true;
  const closed = new Promise<number>((resolve) => {
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  }).finally(() => (running = false));
  const signedIn = async () => (await opts.detectSuccess?.().catch(() => false)) ?? false;

  if (opts.detectSuccess) {
    const deadline = Date.now() + detectTimeoutMs;
    while (running && Date.now() < deadline) {
      await delay(pollIntervalMs);
      if (!running || !(await signedIn())) continue;
      process.stderr.write("Login detected; closing interactive session and finishing registration.\n");
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      const exitCode = await closed;
      clearTimeout(killTimer);
      return { exitCode, success: true, authDetected: true };
    }
  }

  const exitCode = await closed;
  // The user may have interrupted a session that had already signed in.
  const authDetected = exitCode !== 0 && (await signedIn());
  return { exitCode, success: exitCode === 0 || authDetected, authDetected };
}
