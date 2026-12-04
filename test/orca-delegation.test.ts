import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { runOrcaInstall, runOrcaUninstall } from "../src/cli/installer.js";
import { resolveHungryPaths } from "../src/paths.js";

describe("Opt-in Orca account delegation", () => {
  afterEach(() => {
    delete process.env.ORCA_CLI_COMMAND;
  });

  it("delegates claude/opencode, tolerates antigravity's missing system default, skips grok/cursor, and restores prior selections", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-orca-"));
    try {
      const home = join(tmp, "home");
      mkdirSync(home, { recursive: true });
      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: join(home, ".config", "hungry-agents"),
          HUNGRY_AGENTS_DATA_DIR: join(home, ".local", "share", "hungry-agents"),
          HUNGRY_AGENTS_STATE_DIR: join(home, ".local", "state", "hungry-agents"),
        },
        "darwin",
        home,
      );

      // Fake Orca CLI tracking selections in a JSON state file. It refuses
      // `--account system` for antigravity, mirroring the real picker's note
      // that "Antigravity has no `system` default".
      const stateFile = join(tmp, "orca-state.json");
      writeFileSync(
        stateFile,
        JSON.stringify({
          claude: "acct-work",
          opencode: null,
          antigravity: "acct-google",
        }),
      );
      const fakeOrca = join(tmp, "fake-orca");
      writeFileSync(
        fakeOrca,
        `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs");
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, "utf8"));
if (args[0] === "account" && args[1] === "list") {
  const agent = args[args.indexOf("--agent") + 1];
  process.stdout.write(JSON.stringify({ ok: true, result: { selectedAccountId: state[agent] ?? null } }));
  process.exit(0);
}
if (args[0] === "account" && args[1] === "select") {
  const agent = args[args.indexOf("--agent") + 1];
  const account = args[args.indexOf("--account") + 1];
  if (agent === "antigravity" && account === "system") {
    process.stderr.write("Antigravity has no system default.\\n");
    process.exit(1);
  }
  state[agent] = account;
  writeFileSync(stateFile, JSON.stringify(state));
  process.stdout.write(JSON.stringify({ ok: true }));
  process.exit(0);
}
process.stderr.write("unexpected args: " + args.join(" ") + "\\n");
process.exit(2);
`,
        "utf8",
      );
      chmodSync(fakeOrca, 0o755);
      process.env.ORCA_CLI_COMMAND = fakeOrca;

      const res = runOrcaInstall(paths);

      assert.deepEqual(
        res.delegated.map((d) => d.orca_agent_id),
        ["claude", "opencode"],
      );
      assert.equal(res.delegated[0]!.previous_account, "acct-work");
      assert.equal(res.delegated[1]!.previous_account, null);

      const skipByCli = new Map(res.skipped.map((s) => [s.cli, s.reason]));
      assert.ok(
        (skipByCli.get("agy") ?? "").includes("no system default"),
        `agy skip should surface Orca's refusal, got: ${skipByCli.get("agy")}`,
      );
      assert.ok(skipByCli.has("grok"), "grok should be skipped (Orca does not manage it)");
      assert.ok(
        skipByCli.has("cursor"),
        "cursor should be skipped (Orca does not manage it)",
      );

      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      assert.equal(state.claude, "system");
      assert.equal(state.opencode, "system");
      assert.equal(state.antigravity, "acct-google");

      // Delegation record persisted for restore
      assert.equal(existsSync(paths.orcaDelegationFile), true);
      const record = JSON.parse(readFileSync(paths.orcaDelegationFile, "utf8"));
      assert.deepEqual(
        record.entries.map((e: { orca_agent_id: string }) => e.orca_agent_id),
        ["claude", "opencode"],
      );

      const back = runOrcaUninstall(paths);
      assert.deepEqual(
        back.restored.map((r) => r.orca_agent_id),
        ["claude"],
      );
      assert.equal(back.warnings.length, 0);
      const stateAfterRestore = JSON.parse(readFileSync(stateFile, "utf8"));
      assert.equal(stateAfterRestore.claude, "acct-work");
      assert.equal(existsSync(paths.orcaDelegationFile), false);

      // Uninstalling again is a no-op, not an error
      const again = runOrcaUninstall(paths);
      assert.deepEqual(again.restored, []);
      assert.deepEqual(again.warnings, []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails loudly when the Orca CLI is missing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-orca-"));
    try {
      const home = join(tmp, "home");
      mkdirSync(home, { recursive: true });
      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: join(home, ".config", "hungry-agents"),
          HUNGRY_AGENTS_DATA_DIR: join(home, ".local", "share", "hungry-agents"),
          HUNGRY_AGENTS_STATE_DIR: join(home, ".local", "state", "hungry-agents"),
        },
        "darwin",
        home,
      );
      process.env.ORCA_CLI_COMMAND = join(tmp, "definitely-not-orca");

      assert.throws(
        () => runOrcaInstall(paths),
        /Orca CLI not found|failed for every harness/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});