import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { resolveHungryPaths } from "../src/paths.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig } from "../src/config/schema.js";
import {
  readClaudeSessionCwd,
  readClaudeSessionModel,
  tierForModel,
} from "../src/session/cross-provider-resume.js";
import {
  buildImportSeedPrompt,
  importContextHookNotice,
} from "../src/session/import-context.js";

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
test("a long transcript is pointed at and only its end is inlined", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-import-long-"));
  const file = join(tmp, "import.md");
  writeFileSync(file, `OLDEST ${"x".repeat(50_000)} NEWEST`, "utf8");
  const notice = importContextHookNotice({
    HUNGRY_AGENTS_IMPORT_CONTEXT_FILE: file,
  })!;
  assert.ok(notice.length < 9_000);
  assert.ok(notice.includes(file) && notice.includes("NEWEST"));
  assert.ok(!notice.includes("OLDEST"));
  assert.ok(buildImportSeedPrompt("Continue.", file).includes(file));
});

test("claude worktree comes from the transcript, hyphens intact", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-import-cwd-"));
  const file = join(tmp, "session.jsonl");
  writeFileSync(
    file,
    '{"cwd":"/w/telescope-v2"}\n{"cwd":"/w/telescope-v2/Telescope-v2-Remote"}\n',
    "utf8",
  );
  assert.equal(
    readClaudeSessionCwd(file),
    "/w/telescope-v2/Telescope-v2-Remote",
  );
});

test("resume keeps the session's last main-thread model and its tier", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-import-model-"));
  const file = join(tmp, "session.jsonl");
  const row = (model: string, extra = {}) =>
    JSON.stringify({ type: "assistant", message: { model }, ...extra });
  writeFileSync(
    file,
    [
      row("claude-sonnet-5-5"),
      row("claude-opus-5-5", { effort: "medium" }),
      row("claude-haiku-5-5", { isSidechain: true }),
      row("<synthetic>"),
    ].join("\n"),
    "utf8",
  );
  assert.deepEqual(readClaudeSessionModel(file), {
    model: "claude-opus-5-5",
    effort: "medium",
  });
  const account = buildDefaultAccountSpec({
    cli: "claude",
    name: "test",
    defaults: createEmptyConfig().defaults,
  });
  assert.equal(tierForModel([account], "claude", "claude-opus-5-5"), "high");
});
