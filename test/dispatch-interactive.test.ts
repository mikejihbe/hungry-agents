import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildInteractiveArgs } from "../src/cli/dispatch.js";

describe("buildInteractiveArgs", () => {
  it("opens a bare interactive session when there is no seed prompt", () => {
    for (const cli of ["claude", "grok", "cursor", "agy", "opencode"] as const) {
      assert.deepEqual(buildInteractiveArgs(cli, ""), []);
    }
  });

  it("seeds each TUI with its own interactive-prompt syntax", () => {
    assert.deepEqual(buildInteractiveArgs("claude", "hi"), ["hi"]);
    assert.deepEqual(buildInteractiveArgs("grok", "hi"), ["hi"]);
    assert.deepEqual(buildInteractiveArgs("cursor", "hi"), ["hi"]);
    assert.deepEqual(buildInteractiveArgs("agy", "hi"), ["-i", "hi"]);
    assert.deepEqual(buildInteractiveArgs("opencode", "hi"), ["--prompt", "hi"]);
  });
});
