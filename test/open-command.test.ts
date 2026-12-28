import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runOpen } from "../src/cli/commands/session.js";
import type { SessionLaunchRequest } from "../src/session/routed-launcher.js";
import { sandbox } from "./helpers.js";

describe("hungry-agents open", () => {
  it("picks the highest-scoring eligible account and opens its CLI with passthrough args", async () => {
    const s = sandbox();
    s.account("claude:work");
    s.account("agy:personal");
    s.save();
    // Same use, but claude resets sooner.
    s.quota("claude:work", { "5h": [0.2, 1], "7d": [0.1, 100] });
    s.quota("agy:personal", { "gemini-5h": [0.2, 4], "gemini-weekly": [0.1, 100] });

    const launched: SessionLaunchRequest[] = [];
    const open = (query: { cli?: "agy"; extraArgs?: string[] }) =>
      runOpen({ tier: "medium", worktreePath: s.tmp, ...query }, s.paths, (request) => {
        launched.push(request);
        return { status: 0, leaseId: null };
      });

    const res = await open({ extraArgs: ["--resume", "abc"] });
    assert.deepEqual([res.ok, res.account_id, res.cli, res.tier, res.exit_code], [true, "claude:work", "claude", "medium", 0]);
    assert.equal((await open({ cli: "agy" })).account_id, "agy:personal");
    assert.deepEqual(launched.map((l) => [l.accountId, l.cli]), [["claude:work", "claude"], ["agy:personal", "agy"]]);
    assert.deepEqual(launched[0]!.cliArgs, ["--resume", "abc"]);
  });

  it("throws a clear error when no eligible account exists", async () => {
    const s = sandbox();
    s.save();
    await assert.rejects(
      () => runOpen({ tier: "high", cli: "claude", worktreePath: s.tmp }, s.paths),
      /No eligible account found for tier "high" \(cli=claude\)/,
    );
  });

  it("launches the picked CLI binary end-to-end and propagates exit codes", () => {
    const s = sandbox();
    const account = s.account("claude:personal");
    s.save();
    s.quota(account.id, { "5h": [0.15, 3], "7d": [0.05, 120] });
    const captured = join(s.tmp, "captured.json");
    s.fakeCli(
      "claude",
      `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(captured)},
  JSON.stringify({ argv: process.argv.slice(2), configDir: process.env.CLAUDE_CONFIG_DIR }));
process.exit(42);
`,
    );
    const res = s.cli("open", "--tier", "medium", "--", "--foo", "bar");
    assert.equal(res.status, 42, res.stderr);
    const { argv, configDir } = JSON.parse(readFileSync(captured, "utf8")) as { argv: string[]; configDir: string };
    assert.equal(configDir, account.profile_dir);
    assert.equal(argv[argv.indexOf("--model") + 1], "sonnet");
    assert.deepEqual(argv.slice(-2), ["--foo", "bar"]);
  });
});

describe("hungry-agents spawn", () => {
  it("hands args after -- to an interactive child, and adds no bypass over a permission flag", () => {
    const s = sandbox();
    const account = s.account("claude:personal");
    s.save();
    s.quota(account.id, { "5h": [0.15, 3], "7d": [0.05, 120] });
    const captured = join(s.tmp, "captured.json");
    s.fakeCli(
      "claude",
      `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(captured)}, JSON.stringify(process.argv.slice(2)));
`,
    );
    const parent = s.lease(account.id);
    const res = s.cli(
      "spawn", "--parent-lease", parent.lease_id, "--terminal-backend", "hooks_only",
      "--interactive", "--prompt", "hi", "--", "--resume", "abc", "--permission-mode", "plan",
    );
    assert.equal(res.status, 0, res.stderr);
    const argv = JSON.parse(readFileSync(captured, "utf8")) as string[];
    assert.deepEqual(argv.slice(argv.indexOf("hi")), ["hi", "--resume", "abc", "--permission-mode", "plan"]);
    assert.ok(!argv.includes("--dangerously-skip-permissions"), argv.join(" "));
  });
});
