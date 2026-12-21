import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  claudeJsonlToMarkdown,
  decodeClaudeProjectsPath,
  opencodeExportToMarkdown,
  truncateMarkdown,
} from "../src/session/cross-provider-resume.js";

describe("cross-provider resume helpers", () => {
  it("converts OpenCode export JSON to markdown", () => {
    const md = opencodeExportToMarkdown(
      JSON.stringify({
        info: {
          title: "Test",
          location: { directory: "/tmp/proj" },
        },
        messages: [
          { type: "user", text: "hello" },
          {
            type: "assistant",
            content: [{ type: "text", text: "world" }],
          },
        ],
      }),
    );
    assert.match(md, /hello/);
    assert.match(md, /world/);
    assert.match(md, /Test/);
  });

  it("parses Claude jsonl transcripts", () => {
    const dir = join(process.cwd(), ".tmp-test-claude-jsonl");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "abc-123.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "fix the bug" }] },
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "on it" }] },
        }),
      ].join("\n"),
      "utf8",
    );
    const md = claudeJsonlToMarkdown(file);
    assert.match(md, /fix the bug/);
    assert.match(md, /on it/);
  });

  it("decodes claude project directory encodings", () => {
    const path =
      "/Users/m/.claude/projects/-Users-mike-code-repo/sess.jsonl";
    assert.equal(
      path.includes("/projects/")
        ? decodeClaudeProjectsPath(path)
        : null,
      "/Users/mike/code/repo",
    );
  });

  it("truncates very long transcripts", () => {
    const body = "x".repeat(10_000);
    const out = truncateMarkdown(body, 1000);
    assert.ok(out.length < body.length);
    assert.match(out, /truncated/i);
  });
});