import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig, saveConfig } from "../src/config/schema.js";
import { resolveHungryPaths } from "../src/paths.js";
import { FsStateStore } from "../src/state/fs-store.js";

const SESSION = "b0361f4e-53b4-4222-bce4-d5a18fc4323c";

/** An agy session on disk, one agy and one claude account, and fake CLIs. */
function setup(used: { agy: number; claude: number }) {
  const tmp = mkdtempSync(join(tmpdir(), "ha-resume-route-"));
  const env = {
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  };
  const paths = resolveHungryPaths(env, "darwin", tmp);
  const config = createEmptyConfig();
  const store = new FsStateStore(paths);
  for (const cli of ["agy", "claude"] as const) {
    const account = buildDefaultAccountSpec({
      cli,
      name: "default",
      defaults: config.defaults,
      paths,
    });
    account.collector = "manual";
    config.accounts.push(account);
    for (const window of account.windows) {
      store.recordSnapshot({
        account_id: account.id,
        window_id: window.id,
        probed_at_ms: Date.now(),
        utilization: used[cli],
        resets_at_ms: Date.now() + 3_600_000,
        status: "ok",
        latency_ms: 1,
      });
    }
  }
  saveConfig(config, paths);

  const logs = join(
    tmp,
    ".gemini",
    "antigravity-cli",
    "brain",
    SESSION,
    ".system_generated",
    "logs",
  );
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, "transcript_full.jsonl"),
    JSON.stringify({ type: "USER_INPUT", content: "fix the bug" }) + "\n",
  );

  const bin = join(tmp, "bin");
  mkdirSync(bin);
  const launched = join(tmp, "launched");
  // Every harness CLI is faked, so the search never runs a real one.
  for (const name of ["agy", "claude", "grok", "opencode"]) {
    const body = ["agy", "claude"].includes(name)
      ? `echo ${name} >> "${launched}"`
      : "exit 1";
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve("dist/cli.mjs"), ...args], {
      cwd: tmp,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        HOME: tmp,
        ...env,
      },
    });
  const launches = () => {
    try {
      return readFileSync(launched, "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  return { run, launches, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

describe("resume-session routing", () => {
  const cases = [
    { name: "stays on the session's harness while it has quota", agy: 0.1, args: [], expect: ["agy"] },
    { name: "moves to another harness when the session's own is spent", agy: 0.99, args: [], expect: ["claude"] },
    { name: "finds an agy session when --cli asks for claude", agy: 0.1, args: ["--cli", "claude"], expect: ["claude"] },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const t = setup({ agy: c.agy, claude: 0.1 });
      try {
        const res = t.run("resume-session", SESSION, ...c.args);
        assert.equal(res.status, 0, res.stderr);
        assert.deepEqual(t.launches(), c.expect);
      } finally {
        t.cleanup();
      }
    });
  }

  it("waits, saying when, if no account has quota", () => {
    const t = setup({ agy: 0.99, claude: 0.99 });
    try {
      const res = t.run("resume-session", SESSION);
      assert.match(res.stderr, /agy:default: window/);
      assert.match(res.stderr, /claude:default: window/);
      assert.match(
        res.stderr,
        /no quota available, checking again in 1h0\dm at .*[AP]M \S+ when \S+ regains quota/,
      );
      assert.deepEqual(t.launches(), []);
    } finally {
      t.cleanup();
    }
  });
});
