import assert from "node:assert/strict";
import { test } from "node:test";
import { renderHookOutcome } from "../src/hooks/adapters.js";
import { childPrompt } from "../src/orchestration/spawn.js";
import { HookVerdict, NormalizedHookInput } from "../src/scheduler/fuse-types.js";

test("only grok children are told not to chain hungry-agents commands", () => {
  assert.match(childPrompt("grok", "do it"), /^do it\n\nRun each `hungry-agents` command on its own/);
  assert.equal(childPrompt("claude", "do it"), "do it");
  assert.equal(childPrompt("grok", ""), "");
});

test("grok gets model notes in the field it reads", () => {
  const verdict = { allow: true, systemNotice: "n" } as HookVerdict;
  for (const event of ["PreToolUse", "PostToolUse"] as const) {
    const out = JSON.parse(
      renderHookOutcome("grok", { event } as NormalizedHookInput, verdict).stdout,
    );
    assert.equal(out.additionalContext, undefined);
    assert.deepEqual(out.hookSpecificOutput, { hookEventName: event, additionalContext: "n" });
  }
});
