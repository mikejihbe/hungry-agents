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
import { openAgentsStore } from "../src/orchestration/db.js";
import { resolveHungryPaths } from "../src/paths.js";
import { waitForAccount } from "../src/scheduler/recovery.js";
import { selectAccount } from "../src/scheduler/engine.js";
import { readSessionTask, rotatedArgs } from "../src/session/rotation.js";
import { FsStateStore } from "../src/state/fs-store.js";

function workspace() {
  const tmp = mkdtempSync(join(tmpdir(), "ha-rotate-"));
  const env = {
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  };
  const paths = resolveHungryPaths(env, "darwin", tmp);
  const config = createEmptyConfig();
  const store = new FsStateStore(paths);
  const quota = (accountId: string, utilization: number, resetsInMs: number) => {
    for (const window of config.accounts.find((a) => a.id === accountId)!.windows) {
      store.recordSnapshot({
        account_id: accountId,
        window_id: window.id,
        probed_at_ms: Date.now(),
        utilization,
        resets_at_ms: Date.now() + resetsInMs,
        status: "ok",
        latency_ms: 1,
      });
    }
  };
  for (const cli of ["agy", "claude"] as const) {
    const account = buildDefaultAccountSpec({
      cli,
      name: "default",
      defaults: config.defaults,
      paths,
    });
    account.collector = "manual";
    config.accounts.push(account);
    quota(account.id, 0.1, 3_600_000);
  }
  saveConfig(config, paths);
  return {
    tmp,
    env,
    paths,
    config,
    store,
    quota,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

/**
 * A fake agy that runs out of quota, ends its turn through the real Stop hook
 * and then sits there like an idle TUI. The fake claude just records its argv.
 */
function fakeClis(tmp: string) {
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  const agy = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.HUNGRY_AGENTS_STATE_DIR;
const file = path.join(dir, "quotas", "agy-default.json");
const name = fs.readdirSync(path.join(dir, "quotas")).find((f) => f.startsWith("agy"));
const quotas = path.join(dir, "quotas", name);
const q = JSON.parse(fs.readFileSync(quotas, "utf8"));
for (const w of Object.values(q.windows)) w.utilization = 0.99;
fs.writeFileSync(quotas, JSON.stringify(q));
execFileSync(process.execPath, [${JSON.stringify(resolve("dist/hook.mjs"))}, "--harness", "agy", "--event", "Stop"], { input: "{}" });
fs.writeFileSync(path.join(${JSON.stringify(tmp)}, "agy-ran"), process.env.HUNGRY_AGENTS_LEASE_ID);
setInterval(() => {}, 1000);
`;
  const claude = `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(join(tmp, "claude-ran"))},
  JSON.stringify({ lease: process.env.HUNGRY_AGENTS_LEASE_ID, argv: process.argv.slice(2) }));
`;
  for (const [name, body] of Object.entries({ agy, claude })) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

function runShim(
  t: ReturnType<typeof workspace>,
  args: string[],
  extra: Record<string, string> = {},
) {
  const bin = fakeClis(t.tmp);
  return spawnSync(
    process.execPath,
    [resolve("dist/shim.mjs"), "--shim-cli", "agy", "--", ...args],
    {
      cwd: t.tmp,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        HOME: t.tmp,
        ...t.env,
        ...extra,
      },
    },
  );
}

describe("a session that runs out of quota", () => {
  it("is stopped and carried on by another account, with no terminal backend", () => {
    const t = workspace();
    try {
      const res = runShim(t, ["-i", "fix the bug"]);
      assert.equal(res.status, 0, res.stderr);
      const first = readFileSync(join(t.tmp, "agy-ran"), "utf8");
      const next = JSON.parse(readFileSync(join(t.tmp, "claude-ran"), "utf8"));
      assert.equal(next.lease, first);
      assert.match(next.argv.at(-1), /## Original task\n\nfix the bug/);
      assert.match(next.argv.at(-1), /## Handoff/);
      const lease = t.store.getLease(first)!;
      assert.equal(lease.account_id, "claude:default");
      assert.equal(lease.state, "EXITED");
    } finally {
      t.cleanup();
    }
  });

  it("tells a parent, and keeps the id its reports and close_child use", () => {
    const t = workspace();
    try {
      const parent = t.store.createLease({
        account_id: "claude:default",
        cli: "claude",
        tier: "medium",
        pid: process.pid,
        worktree_path: t.tmp,
        grace_remaining: 4,
      });
      const res = runShim(t, ["-i", "do the subtask"], {
        HUNGRY_AGENTS_PARENT_LEASE_ID: parent.lease_id,
        HUNGRY_AGENTS_ATTACH_CHILD: "1",
      });
      assert.equal(res.status, 0, res.stderr);
      const childId = readFileSync(join(t.tmp, "agy-ran"), "utf8");
      const agents = openAgentsStore(t.paths);
      try {
        assert.equal(agents.getSpawnByChild(childId)?.parent_lease_id, parent.lease_id);
        const notes = agents.listPendingForHook(parent.lease_id).map((m) => m.body);
        assert.match(notes.join("\n"), /Moved to claude:default/);
      } finally {
        agents.close();
      }
    } finally {
      t.cleanup();
    }
  });

  it("sleeps until quota is back, then carries on", async () => {
    const t = workspace();
    try {
      t.quota("agy:default", 0.99, 2 * 3_600_000);
      t.quota("claude:default", 0.99, 3 * 3_600_000);
      let now = Date.now();
      const lines: string[] = [];
      const { candidate } = await waitForAccount({
        config: t.config,
        route: async () =>
          selectAccount(t.config, t.store, { nowMs: now, worktreePath: t.tmp }),
        pick: () => undefined,
        log: (line) => lines.push(line),
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          // The manual meters need a fresh reading once the window has reset.
          if (now > Date.now() + 2 * 3_600_000) {
            for (const w of t.config.accounts[0]!.windows) {
              t.store.recordSnapshot({
                account_id: "agy:default",
                window_id: w.id,
                probed_at_ms: now,
                utilization: 0,
                resets_at_ms: now + 3_600_000,
                status: "ok",
                latency_ms: 1,
              });
            }
          }
        },
      });
      assert.equal(candidate?.account_id, "agy:default");
      assert.match(lines.join("\n"), /checking again in 2h0\dm at .* when agy:default regains quota/);
    } finally {
      t.cleanup();
    }
  });
});

describe("carrying a session's arguments to the next account", () => {
  it("keeps flags on the same harness and drops ones that reopen the old conversation", () => {
    const task = readSessionTask("claude", ["--resume", "abc", "--verbose", "-p", "do it"]);
    assert.equal(task.headless, true);
    assert.deepEqual(rotatedArgs(task, "claude", "next"), ["--verbose", "-p", "next"]);
  });

  it("builds fresh arguments for another harness", () => {
    const task = readSessionTask("opencode", ["run", "do it"]);
    assert.deepEqual(rotatedArgs(task, "agy", "next"), ["-p", "next"]);
  });
});
