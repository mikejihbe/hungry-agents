/** Shared setup: a throwaway installation with its own config, state, home and fake CLIs. */
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { withEnv } from "../src/smoke/types.js";
import { type ChildProcess, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { KNOWN_MODELS, modelListFile } from "../src/config/models.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig, saveConfig } from "../src/config/schema.js";
import type { AgentsStore } from "../src/orchestration/db.js";
import { resolveHungryPaths } from "../src/paths.js";
import { evaluateAccountQuota } from "../src/scheduler/account-quota-view.js";
import { selectAccount } from "../src/scheduler/engine.js";
import { StoreEvaluationContext } from "../src/scheduler/evaluation-context.js";
import { type CreateLeaseInput, FsStateStore } from "../src/state/fs-store.js";
import { startOf } from "../src/state/processes.js";
import type { AccountSpec, HarnessId, ProbeStatus } from "../src/types.js";

// Tests are often run from inside a managed session, which must not leak in.
for (const name of Object.keys(process.env)) {
  if (/^(HUNGRY_AGENTS|REX)_|^(CLAUDE_CONFIG_DIR|GROK_HOME|CODEX_HOME)$/.test(name)) delete process.env[name];
}

export const HOUR = 3_600_000;

/** A folder that is removed when the test process ends. */
export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ha-test-")));
  // A background process a test started may still be writing here, so the removal retries.
  process.on("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows holds a folder while a child is still exiting. A leftover one fails nothing.
    }
  });
  return dir;
}

export function writeJson(file: string, value: unknown): string {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
  return file;
}

export function writeJsonLines(file: string, rows: unknown[]): string {
  writeFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  return file;
}

export { withEnv };

type InsertMessageInput = Parameters<AgentsStore["insertMessage"]>[0];

/** A message from one lease to another, as the agents store takes it. */
export function mail(
  from: string,
  to: string,
  body: string,
  more: Partial<InsertMessageInput> = {},
): InsertMessageInput {
  return { root_lease_id: "root", from_lease_id: from, to_lease_id: to, kind: "context", deliver: "hook", body, ...more };
}

/**
 * An executable `name` in `dir` that runs `script`, which starts with `#!`.
 * Windows has no shebang, so there it is a `.cmd` script beside it, as npm writes one.
 */
export function fakeProgram(dir: string, name: string, script: string): string {
  mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    writeFileSync(join(dir, name), script, { mode: 0o755 });
    return join(dir, name);
  }
  const shell = script.startsWith("#!/bin/sh");
  const file = `${name}.${shell ? "sh" : /^import /m.test(script) ? "mjs" : "js"}`;
  writeFileSync(join(dir, file), script);
  const shim = `@ECHO off\r\nSET dp0=%~dp0\r\nSET "_prog=${shell ? "sh" : "node"}"\r\n"%_prog%" "%dp0%\\${file}" %*\r\n`;
  writeFileSync(join(dir, `${name}.cmd`), shim);
  return join(dir, `${name}.cmd`);
}

/** The fields of a lease that say `proc` runs it. */
export const runBy = (proc: ChildProcess) => ({ pid: proc.pid!, pid_started: startOf(proc.pid!) });

export type Sandbox = ReturnType<typeof sandbox>;

export function sandbox() {
  const tmp = tempDir();
  const dirs = {
    // Windows finds the home directory and app data by these, not by HOME.
    USERPROFILE: tmp,
    APPDATA: join(tmp, "AppData", "Roaming"),
    LOCALAPPDATA: join(tmp, "AppData", "Local"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  };
  const bin = join(tmp, "bin");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...dirs,
    HOME: tmp,
    PATH: `${bin}${delimiter}${process.env["PATH"]}`,
  };
  const paths = resolveHungryPaths(dirs, process.platform, tmp);
  const store = new FsStateStore(paths);
  const config = createEmptyConfig();

  /** Runs one of the built programs in `dist/`. */
  const run = (program: string, args: string[], more: { env?: NodeJS.ProcessEnv; input?: string } = {}) =>
    spawnSync(process.execPath, [resolve("dist", `${program}.mjs`), ...args], {
      cwd: tmp,
      encoding: "utf8",
      timeout: 30_000,
      input: more.input,
      env: { ...env, ...more.env },
    });

  return {
    tmp,
    dirs,
    env,
    paths,
    store,
    config,
    run,
    cli: (...args: string[]) => run("cli", args),
    hook: (harness: HarnessId, event: string, leaseId: string, payload: unknown) =>
      run("hook", ["--harness", harness, "--event", event], {
        input: JSON.stringify(payload),
        env: { HUNGRY_AGENTS_LEASE_ID: leaseId },
      }),
    /** Puts an executable first on the PATH. */
    fakeCli: (name: string, script: string) => fakeProgram(bin, name, script),
    /** Registers an account such as `claude:work` with its harness's defaults. */
    account(id: string, more: Partial<AccountSpec> = {}): AccountSpec {
      const [cli, name] = id.split(":") as [HarnessId, string];
      const spec = buildDefaultAccountSpec({
        cli,
        name,
        includedOnly: more.included_only,
        defaults: config.defaults,
        paths,
      });
      const account = Object.assign(spec, more);
      config.accounts.push(account);
      // Already read, so that no test asks a CLI for its models by accident.
      writeJson(modelListFile(paths, id), { checked_at_ms: Date.now(), ok: true, models: KNOWN_MODELS[cli] ?? [] });
      return account;
    },
    save: () => saveConfig(config, paths),
    lease: (accountId = "claude:work", more: Partial<CreateLeaseInput> = {}) =>
      store.createLease({
        account_id: accountId,
        cli: accountId.split(":")[0] as HarnessId,
        tier: "medium",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
        ...more,
      }),
    /** Records `[used fraction, hours until reset]` per window. */
    quota(
      accountId: string,
      windows: Record<string, [used: number, resetsInHours: number | null]>,
      more: { now?: number | undefined; ageMs?: number; status?: ProbeStatus; error?: string } = {},
    ) {
      const now = more.now ?? Date.now();
      store.recordAccountQuotes(
        accountId,
        Object.entries(windows).map(([window_id, [utilization, hours]]) => ({
          account_id: accountId,
          window_id,
          probed_at_ms: now - (more.ageMs ?? 0),
          utilization,
          resets_at_ms: hours === null ? null : now + hours * HOUR,
          status: more.status ?? "ok",
          latency_ms: 1,
          error_msg: more.error,
        })),
      );
    },
    /** The same reading for every window of the account; `__health__` for one with none. */
    quotaAll(accountId: string, used: number, resetsInHours: number, more: { now?: number | undefined; ageMs?: number } = {}) {
      const ids = config.accounts.find((a) => a.id === accountId)!.windows.map((w) => w.id);
      const windows = ids.length > 0 ? ids : ["__health__"];
      this.quota(accountId, Object.fromEntries(windows.map((id) => [id, [used, resetsInHours]])), more);
    },
    view: (account: AccountSpec, now: number, windowIds?: string[]) =>
      evaluateAccountQuota(account, config.defaults, new StoreEvaluationContext(store), now, windowIds),
    pick: (query: Parameters<typeof selectAccount>[2] = {}) => selectAccount(config, store, query),
  };
}

/** A parent session on agy with quota to spare, for the smoke to start children under. */
export function smokeParent(script: string) {
  const s = sandbox();
  const account = s.account("agy:smoke", { collector: "manual" });
  s.quotaAll(account.id, 0.1, 3);
  s.save();
  s.fakeCli("agy", script);
  const parentLeaseId = s.lease(account.id).lease_id;
  const vars = { ...s.dirs, HOME: s.tmp, PATH: s.env["PATH"]!, HUNGRY_AGENTS_REX_BIN: "/nonexistent/rex" };
  return { ...s, parentLeaseId, vars };
}

/** The part of a fake codex script that answers its app server's calls; `result` sees `method` and `params`. */
export const fakeAppServer = (result: string): string => `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id !== undefined) process.stdout.write(JSON.stringify({ id, result: ${result} }) + "\\n");
});`;

/** Waits for `done`, failing with `what` after 15 seconds. */
export async function until(what: string, done: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 15_000; !done(); await delay(50)) assert.ok(Date.now() < deadline, what);
}
