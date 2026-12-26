import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { buildImportSeedPrompt, importContextHookNotice } from "../src/session/import-context.js";
import { sandbox, tempDir, withEnv } from "./helpers.js";

function importFile(text: string): string {
  const file = join(tempDir(), "import.md");
  writeFileSync(file, text);
  return file;
}

test("SessionStart injects the imported transcript named in the environment", async () => {
  const s = sandbox();
  const leaseId = "00000000-0000-4000-8000-00000000test";
  const file = importFile("prior user asked for telemetry");
  const { systemNotice } = await withEnv({ HUNGRY_AGENTS_IMPORT_CONTEXT_FILE: file }, () =>
    runManagedHookPipeline({
      leaseId,
      input: { event: "SessionStart", leaseId, cwd: s.tmp },
      paths: s.paths,
      config: s.config,
    }),
  );
  assert.match(systemNotice ?? "", /Imported prior[\s\S]*telemetry/);
});

test("a long transcript is pointed at and only its end is inlined", () => {
  const file = importFile(`OLDEST ${"x".repeat(50_000)} NEWEST`);
  const notice = importContextHookNotice({ HUNGRY_AGENTS_IMPORT_CONTEXT_FILE: file })!;
  assert.ok(notice.length < 9_000);
  assert.ok(notice.includes(file) && notice.includes("NEWEST"));
  assert.ok(!notice.includes("OLDEST"));
  assert.ok(buildImportSeedPrompt("Continue.", file).includes(file));
});
