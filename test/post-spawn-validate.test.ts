import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildMatrixSpawnPrompt,
  smokeMarker,
} from "../src/smoke/post-spawn-validate.js";

test("smokeMarker is stable per harness", () => {
  assert.equal(smokeMarker("agy"), "SMOKED-agy");
  assert.equal(smokeMarker("claude"), "SMOKED-claude");
});

test("buildMatrixSpawnPrompt includes marker and agents post", () => {
  const p = buildMatrixSpawnPrompt("grok", "rex");
  assert.match(p, /SMOKED-grok/);
  assert.match(p, /grok\/rex/);
  assert.match(p, /agents post --kind result/);
});