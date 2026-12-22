import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEmptyConfig } from "../src/config/schema.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { resolveHungryPaths } from "../src/paths.js";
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
  const paths = resolveHungryPaths({
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  });
  const prev = process.env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE;
  process.env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE = file;
  try {
    const verdict = runManagedHookPipeline({
      leaseId: "00000000-0000-4000-8000-00000000test",
      input: {
        event: "SessionStart",
        leaseId: "00000000-0000-4000-8000-00000000test",
        cwd: tmp,
      },
      paths,
      config: createEmptyConfig(),
    });
    assert.ok(verdict.systemNotice?.includes("telemetry"));
  } finally {
    if (prev === undefined) delete process.env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE;
    else process.env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE = prev;
  }
});