import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rexTabTopic, rexWindowTopic } from "../src/orchestration/terminal-backends/rex-tab-title.js";

describe("rexTabTopic", () => {
  it("takes the first non-empty line and strips light markdown", () => {
    assert.equal(rexTabTopic("  \n## Fix Rex tab names\n\nDetails here."), "Fix Rex tab names");
    assert.equal(rexTabTopic("- Investigate quota rollover bug in hooks"), "Investigate quota rollover bug in hooks");
  });

  it("truncates long lines on a word boundary", () => {
    const long = "Implement comprehensive validation for every orchestration spawn path across all harnesses";
    const out = rexTabTopic(long)!;
    assert.ok(out.endsWith("…"));
    assert.ok(out.length <= 52);
  });

  it("prefers the task prompt over an opaque label", () => {
    assert.equal(
      rexWindowTopic("Review PR #105: cursor sign-in routing", "herald-91"),
      "Review PR #105: cursor sign-in routing",
    );
    assert.equal(rexWindowTopic("", "herald-91"), "herald-91");
  });
});