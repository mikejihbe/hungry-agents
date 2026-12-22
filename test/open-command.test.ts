import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { runInstall, runUninstall } from "../src/cli/installer.js";
import { runOpen } from "../src/cli/commands/open.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig, saveConfig } from "../src/config/schema.js";
import { resolveHungryPaths } from "../src/paths.js";
import type { ShimLaunchRequest } from "../src/session/routed-launcher.js";
import { FsStateStore } from "../src/state/fs-store.js";

function withTempWorkspace(
  fn: (ctx: {
    tmp: string;
    paths: ReturnType<typeof resolveHungryPaths>;
    store: FsStateStore;
  }) => Promise<void> | void,
): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "ha-open-"));
  const paths = resolveHungryPaths(
    {
      HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
      HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
      HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    },
    "darwin",
    tmp,
  );
  const store = new FsStateStore(paths);
  return Promise.resolve(fn({ tmp, paths, store })).finally(() => {
    rmSync(tmp, { recursive: true, force: true });
  });
}

describe("hungry-agents open", () => {
  it("picks the highest-scoring eligible account and opens its CLI with passthrough args", async () => {
    await withTempWorkspace(async ({ tmp, paths, store }) => {
      const cfg = createEmptyConfig();
      const claude = buildDefaultAccountSpec({
        cli: "claude",
        name: "work",
        defaults: cfg.defaults,
        paths,
      });
      const agy = buildDefaultAccountSpec({
        cli: "agy",
        name: "personal",
        defaults: cfg.defaults,
        paths,
      });
      cfg.accounts.push(claude, agy);
      saveConfig(cfg, paths);

      const now = Date.now();
      // claude:work resets sooner (1h vs 4h) with identical utilization -> wins pick
      store.recordAccountQuotes("claude:work", [
        {
          account_id: "claude:work",
          window_id: "5h",
          probed_at_ms: now,
          utilization: 0.2,
          resets_at_ms: now + 1 * 3600_000,
          status: "ok",
          latency_ms: 10,
        },
        {
          account_id: "claude:work",
          window_id: "7d",
          probed_at_ms: now,
          utilization: 0.1,
          resets_at_ms: now + 100 * 3600_000,
          status: "ok",
          latency_ms: 10,
        },
      ]);
      store.recordAccountQuotes("agy:personal", [
        {
          account_id: "agy:personal",
          window_id: "gemini-5h",
          probed_at_ms: now,
          utilization: 0.2,
          resets_at_ms: now + 4 * 3600_000,
          status: "ok",
          latency_ms: 10,
        },
        {
          account_id: "agy:personal",
          window_id: "gemini-weekly",
          probed_at_ms: now,
          utilization: 0.1,
          resets_at_ms: now + 100 * 3600_000,
          status: "ok",
          latency_ms: 10,
        },
      ]);

      let launched: ShimLaunchRequest | null = null;
      const res = await runOpen(
        {
          tier: "medium",
          extraArgs: ["--resume", "abc"],
          worktreePath: tmp,
        },
        paths,
        {
          launchSession: (_bundles, req) => {
            launched = req;
            return { status: 0, leaseOutFile: req.leaseOutFile ?? "" };
          },
        },
      );

      assert.equal(res.ok, true);
      assert.equal(res.account_id, "claude:work");
      assert.equal(res.cli, "claude");
      assert.equal(res.tier, "medium");
      assert.equal(res.exit_code, 0);
      assert.ok(launched);
      assert.equal((launched as ShimLaunchRequest).accountId, "claude:work");
      assert.equal((launched as ShimLaunchRequest).cli, "claude");
      assert.deepEqual((launched as ShimLaunchRequest).cliArgs, ["--resume", "abc"]);

      // Respects --cli filter just like `pick --cli agy`
      let launchedFiltered: ShimLaunchRequest | null = null;
      const filtered = await runOpen(
        { tier: "medium", cli: "agy", worktreePath: tmp },
        paths,
        {
          launchSession: (_bundles, req) => {
            launchedFiltered = req;
            return { status: 0, leaseOutFile: req.leaseOutFile ?? "" };
          },
        },
      );
      assert.equal(filtered.account_id, "agy:personal");
      assert.equal(filtered.cli, "agy");
      assert.equal((launchedFiltered as ShimLaunchRequest | null)?.cli, "agy");
    });
  });

  it("throws a clear error when no eligible account exists", async () => {
    await withTempWorkspace(async ({ tmp, paths }) => {
      const cfg = createEmptyConfig();
      saveConfig(cfg, paths);

      await assert.rejects(
        () => runOpen({ tier: "high", cli: "claude", worktreePath: tmp }, paths),
        /No eligible account found for tier "high" \(cli=claude\)/,
      );
    });
  });

  it("launches the picked CLI binary end-to-end and propagates exit codes", async () => {
    await withTempWorkspace(async ({ tmp, paths, store }) => {
      const cfg = createEmptyConfig();
      const claude = buildDefaultAccountSpec({
        cli: "claude",
        name: "personal",
        defaults: cfg.defaults,
        paths,
      });
      cfg.accounts.push(claude);
      saveConfig(cfg, paths);

      const now = Date.now();
      store.recordAccountQuotes("claude:personal", [
        {
          account_id: "claude:personal",
          window_id: "5h",
          probed_at_ms: now,
          utilization: 0.15,
          resets_at_ms: now + 3 * 3600_000,
          status: "ok",
          latency_ms: 5,
        },
        {
          account_id: "claude:personal",
          window_id: "7d",
          probed_at_ms: now,
          utilization: 0.05,
          resets_at_ms: now + 120 * 3600_000,
          status: "ok",
          latency_ms: 5,
        },
      ]);

      const fakeBinDir = join(tmp, "bin");
      mkdirSync(fakeBinDir, { recursive: true });
      const captureFile = join(tmp, "captured.json");
      const fakeClaude = join(fakeBinDir, "claude");
      writeFileSync(
        fakeClaude,
        `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  configDir: process.env.CLAUDE_CONFIG_DIR || null,
}));
process.exit(Number(process.env.FAKE_EXIT_CODE || "0"));
`,
        "utf8",
      );
      chmodSync(fakeClaude, 0o755);

      const cliMjs = resolve("dist/cli.mjs");
      const baseEnv = {
        ...process.env,
        PATH: `${fakeBinDir}${delimiter}${process.env.PATH ?? ""}`,
        HUNGRY_AGENTS_CONFIG_DIR: paths.configDir,
        HUNGRY_AGENTS_DATA_DIR: paths.dataDir,
        HUNGRY_AGENTS_STATE_DIR: paths.stateDir,
        HUNGRY_AGENTS_QUIET: "1",
      };

      const okRun = spawnSync(
        process.execPath,
        [cliMjs, "open", "--tier", "medium", "--", "--foo", "bar"],
        { encoding: "utf8", env: baseEnv, cwd: tmp },
      );
      assert.equal(okRun.status, 0, okRun.stderr);

      const captured = JSON.parse(readFileSync(captureFile, "utf8")) as {
        argv: string[];
        configDir: string | null;
      };
      assert.equal(captured.configDir, claude.profile_dir);
      assert.ok(captured.argv.includes("--model"));
      assert.ok(captured.argv.includes("sonnet"));
      assert.ok(captured.argv.includes("--foo"));
      assert.ok(captured.argv.includes("bar"));

      const failRun = spawnSync(
        process.execPath,
        [cliMjs, "open", "--tier", "medium"],
        {
          encoding: "utf8",
          env: { ...baseEnv, FAKE_EXIT_CODE: "42" },
          cwd: tmp,
        },
      );
      assert.equal(failRun.status, 42, failRun.stderr);
    });
  });

  it("opens agy without --settings hooks and installs a native Antigravity plugin", async () => {
    await withTempWorkspace(async ({ tmp, paths, store }) => {
      const home = join(tmp, "home");
      mkdirSync(home, { recursive: true });
      const manifest = runInstall(paths, {
        homeDir: home,
        platform: "darwin",
        modifyPath: false,
        installDaemon: false,
      });

      const pluginLink = join(home, ".gemini", "config", "plugins", "hungry-agents");
      assert.equal(manifest.agy_plugin_symlink, pluginLink);
      assert.equal(lstatSync(pluginLink).isSymbolicLink(), true);
      const pluginJson = JSON.parse(
        readFileSync(join(pluginLink, "plugin.json"), "utf8"),
      ) as { name?: string };
      assert.equal(pluginJson.name, "hungry-agents");
      const hooksJson = JSON.parse(
        readFileSync(join(pluginLink, "hooks.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.ok(hooksJson["hungry-agents-fuse"], "top-level hook entry present");
      assert.equal(hooksJson.hooks, undefined, "must not wrap hooks.json in outer hooks key");

      const cfg = createEmptyConfig();
      const agy = buildDefaultAccountSpec({
        cli: "agy",
        name: "personal",
        defaults: cfg.defaults,
        paths,
      });
      cfg.accounts.push(agy);
      saveConfig(cfg, paths);

      const now = Date.now();
      store.recordAccountQuotes("agy:personal", [
        {
          account_id: "agy:personal",
          window_id: "gemini-5h",
          probed_at_ms: now,
          utilization: 0.1,
          resets_at_ms: now + 4 * 3600_000,
          status: "ok",
          latency_ms: 5,
        },
        {
          account_id: "agy:personal",
          window_id: "gemini-weekly",
          probed_at_ms: now,
          utilization: 0.1,
          resets_at_ms: now + 100 * 3600_000,
          status: "ok",
          latency_ms: 5,
        },
      ]);

      const fakeBinDir = join(tmp, "bin");
      mkdirSync(fakeBinDir, { recursive: true });
      const captureFile = join(tmp, "agy-captured.json");
      const fakeAgy = join(fakeBinDir, "agy");
      writeFileSync(
        fakeAgy,
        `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ argv: process.argv.slice(2) }));
process.exit(0);
`,
        "utf8",
      );
      chmodSync(fakeAgy, 0o755);

      const cliMjs = resolve("dist/cli.mjs");
      const res = spawnSync(
        process.execPath,
        [cliMjs, "open", "--cli", "agy", "--tier", "medium"],
        {
          encoding: "utf8",
          cwd: tmp,
          env: {
            ...process.env,
            PATH: `${fakeBinDir}${delimiter}${process.env.PATH ?? ""}`,
            HUNGRY_AGENTS_CONFIG_DIR: paths.configDir,
            HUNGRY_AGENTS_DATA_DIR: paths.dataDir,
            HUNGRY_AGENTS_STATE_DIR: paths.stateDir,
            HUNGRY_AGENTS_QUIET: "1",
          },
        },
      );
      assert.equal(res.status, 0, res.stderr);
      const captured = JSON.parse(readFileSync(captureFile, "utf8")) as {
        argv: string[];
      };
      assert.equal(
        captured.argv.includes("--settings"),
        false,
        `agy must not be invoked with --settings (got ${JSON.stringify(captured.argv)})`,
      );
      assert.ok(captured.argv.includes("--model"));
      assert.ok(captured.argv.includes("gemini-4-carbon-medium"));

      runUninstall(paths, { homeDir: home, platform: "darwin" });
      assert.equal(existsSync(pluginLink), false);
    });
  });
});
