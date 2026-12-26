import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { writeExplicitHandoff } from "../src/handoff/fallback.js";
import { evaluateHookEvent } from "../src/scheduler/fuse-engine.js";
import { wrapUpShellObjection } from "../src/scheduler/fuse-policy.js";
import { sandbox } from "./helpers.js";

describe("Three-Stage Fuse, Per-Lease Handoff Isolation, & Cross-Harness Hooks", () => {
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
    assert.equal(wrapUpShellObjection("git add -A && git commit -m 'save'", false), null);
    assert.notEqual(wrapUpShellObjection("npm test", false), null);
    assert.notEqual(wrapUpShellObjection("git push", false), null);
  });

  it("blocks tools past the fuse, counts down grace, and tells each harness in its own way", () => {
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
  });
});
