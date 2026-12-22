import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { importContextHookNotice } from "../src/session/import-context.js";

test("importContextHookNotice reads markdown path from env", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-import-"));
  const file = join(tmp, "import.md");
  writeFileSync(file, "# hello\n\nbody", "utf8");
  const notice = importContextHookNotice({
    HUNGRY_AGENTS_IMPORT_CONTEXT_FILE: file,
  });
  assert.ok(notice?.includes("hello"));
  assert.ok(notice?.includes("Imported prior"));
});

test("SessionStart pipeline injects import context", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-import-hook-"));
  const file = join(tmp, "import.md");
  writeFileSync(file, "prior user asked for telemetry", "utf8");
  const prev = process.env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE;
  process.env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE = file;
  try {
    const verdict = runManagedHookPipeline({
      leaseId: "00000000-0000-4000-8000-00000000test",
      input: {
        event: "SessionStart",
        leaseId: "00000000-0000-4000-8000-00000000test",
        harness: "claude",
        toolName: null,
        raw: {},
      },
    });
    assert.ok(verdict.systemNotice?.includes("telemetry"));
  } finally {
    if (prev === undefined) delete process.env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE;
    else process.env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE = prev;
  }
});