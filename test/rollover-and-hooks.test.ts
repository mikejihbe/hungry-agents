import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createEmptyConfig } from "../src/config/schema.js";
import { writeExplicitHandoff } from "../src/handoff/fallback.js";
import type { HookHarness } from "../src/hooks/adapters.js";
import { evaluateHookEvent } from "../src/scheduler/rollover-engine.js";
import { computeWindowThresholds, wrapUpShellObjection } from "../src/scheduler/rollover-policy.js";
import type { WindowEvaluation } from "../src/types.js";
import { sandbox } from "./helpers.js";

describe("Three-Stage Rollover, Per-Lease Handoff Isolation, & Cross-Harness Hooks", () => {
  it("isolates concurrent handoffs per lease in the exact same worktree without git dirtiness", () => {
    const { store, lease, tmp } = sandbox();
    const repo = join(tmp, "shared-repo");
    const [a, b] = ["claude:work", "grok:work"].map((id) => lease(id, { worktree_path: repo })) as [
      ReturnType<typeof lease>,
      ReturnType<typeof lease>,
    ];
    const files = [a, b].map(
      (l) => writeExplicitHandoff({ store, lease: l, summaryMarkdown: `Progress from ${l.account_id}` }).handoffPath,
    );
    assert.notEqual(files[0], files[1]);
    assert.match(readFileSync(files[0]!, "utf8"), /Progress from claude:work/);
    assert.match(readFileSync(files[1]!, "utf8"), /Progress from grok:work/);
    assert.ok(!existsSync(join(repo, ".hungry-agents")));

    assert.equal(store.listUnclaimedHandoffs(repo).length, 2);
    store.claimLeaseHandoff(a.lease_id, "successor-lease-1");
    assert.deepEqual(store.listUnclaimedHandoffs(repo).map((h) => h.lease_id), [b.lease_id]);
  });

  it("allows only saving work in a wrap-up shell", () => {
    for (const command of [
      "git add -A && git commit -m 'save; then rest'",
      "git -C ../repo status",
      "git add -A\ngit commit -m save",
      "cd repo",
      'hungry-agents handoff --summary "half done"',
      "hungry-agents agents post --kind result --outcome succeeded --body done",
      "hungry-agents agents send --to abc --body hi",
    ]) {
      assert.equal(wrapUpShellObjection(command, false), null, command);
    }
    for (const command of [
      "",
      "npm test",
      "git push",
      "git -C ../repo push",
      "git status; npm test",
      "git status\nnpm test",
      "git status & npm test",
      "git diff | sh",
      "git log > file",
      "git add $(npm test)",
      "git add `npm test`",
      "git commit --no-verify -m x",
      "git commit -n -m x",
      "hungry-agents agents close --child abc",
    ]) {
      assert.notEqual(wrapUpShellObjection(command, false), null, command);
    }
    assert.equal(wrapUpShellObjection("git commit --no-verify -m x", true), null);
  });

  it("blocks tools past the limit, counts down grace, and tells each harness in its own way", () => {
    const s = sandbox();
    s.account("claude:work", { included_only: true });
    s.save();
    const lease = s.lease("claude:work", { grace_remaining: 2 });
    s.quota("claude:work", { "5h": [0.905, 3], "7d": [0.2, 80] });
    const before = (tool: object) =>
      evaluateHookEvent(
        s.config,
        s.store,
        { event: "PreToolUse", leaseId: lease.lease_id, cwd: s.tmp, ...tool },
        s.paths,
      );

    // A blocked command costs no grace; writing the handoff does.
    const blocked = before({ toolName: "Bash", category: "shell", shellCommand: "pytest" });
    assert.deepEqual([blocked.allow, blocked.graceRemaining], [false, 2]);
    const handoff = before({ toolName: "Write", category: "write", targetPath: s.store.handoffFilePath(lease.lease_id) });
    assert.deepEqual([handoff.allow, handoff.graceRemaining], [true, 1]);

    const claude = s.hook("claude", "PreToolUse", lease.lease_id, {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "pytest" },
    });
    assert.equal(claude.status, 2);
    assert.match(claude.stderr, /Blocked:/);
    for (const [harness, payload] of [
      ["grok", { hookEventName: "PreToolUse", toolName: "Bash", toolInput: { command: "pytest" } }],
      ["agy", { hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "pytest" } } }],
    ] as const) {
      const res = s.hook(harness, "PreToolUse", lease.lease_id, payload);
      assert.equal(res.status, 0, harness);
      assert.equal(JSON.parse(res.stdout).decision, "deny", harness);
    }
    const opencode = s.hook("opencode", "PreToolUse", lease.lease_id, { tool: "shell", args: { command: "pytest" } });
    assert.equal(JSON.parse(opencode.stdout).allow, false);

    // Our own tools and the handoff file stay open; nothing else can be written.
    const agyMcp = { toolCall: { name: "call_mcp_tool", args: { ServerName: "hungry-agents" } } };
    assert.equal(s.hook("agy", "PreToolUse", lease.lease_id, agyMcp).stdout, "");
    assert.equal(before({ toolName: "Write", category: "write", targetPath: join(s.tmp, "app.ts") }).allow, false);

    // The last call uses up the grace. From then on even saving work is refused, and a lower reading changes nothing.
    const agyShell = { toolCall: { name: "run_command", args: { CommandLine: "git status" } } };
    assert.equal(s.hook("agy", "PreToolUse", lease.lease_id, agyShell).stdout, "");
    s.quota("claude:work", { "5h": [0.1, 3], "7d": [0.2, 80] });
    const spent = before({ toolName: "Bash", category: "shell", shellCommand: "git status" });
    assert.deepEqual([spent.allow, spent.leaseState], [false, "ROLLING_OVER"]);
  });

  it("warns when any window is near its limit, not only the last", () => {
    const near = (id: string, used: number) => ({ window_id: id, effective_utilization: used, hard_limit: 0.9 });
    const verdict = computeWindowThresholds(
      [near("5h", 0.87), near("7d", 0.1)] as WindowEvaluation[],
      createEmptyConfig().defaults,
    );
    assert.deepEqual([verdict.triggeredWarn, verdict.triggeredRollover], [true, false]);
  });

  it("refuses the tool when the hook itself fails, and lets every other event pass", () => {
    const s = sandbox();
    const lease = s.lease().lease_id;
    s.save();
    writeFileSync(s.paths.configFile, "not toml [");
    const denied: Record<HookHarness, (res: ReturnType<typeof s.hook>) => boolean> = {
      claude: (res) => res.status === 2,
      codex: (res) => res.status === 2,
      grok: (res) => JSON.parse(res.stdout).decision === "deny",
      agy: (res) => JSON.parse(res.stdout).decision === "deny",
      opencode: (res) => JSON.parse(res.stdout).allow === false,
    };
    for (const harness of Object.keys(denied) as HookHarness[]) {
      assert.ok(denied[harness](s.hook(harness, "PreToolUse", lease, {})), harness);
      const after = s.hook(harness, "PostToolUse", lease, {});
      assert.match(after.stderr, /hook error/, harness);
      assert.equal(after.status, 0, harness);
      assert.doesNotMatch(after.stdout, /deny|"allow":false/, harness);
    }
  });
});
