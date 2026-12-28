import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  agyTranscriptJsonlToMarkdown,
  claudeJsonlToMarkdown,
  decodeClaudeProjectsPath,
  opencodeExportToMarkdown,
  parseAgyAnnotationTitle,
  readClaudeSessionCwd,
  readClaudeSessionModel,
  tierForModel,
  truncateMarkdown,
} from "../src/session/cross-provider-resume.js";
import { sandbox, tempDir, writeJsonLines } from "./helpers.js";

const text = (value: string) => [{ type: "text", text: value }];
const session = (rows: unknown[]) => writeJsonLines(join(tempDir(), "session.jsonl"), rows);

describe("cross-provider resume helpers", () => {
  it("converts OpenCode export JSON to markdown", () => {
    const md = opencodeExportToMarkdown(
      JSON.stringify({
        info: { title: "Test", location: { directory: "/tmp/proj" } },
        messages: [{ type: "user", text: "hello" }, { type: "assistant", content: text("world") }],
      }),
    );
    assert.match(md, /Test[\s\S]*hello[\s\S]*world/);
  });

  it("parses Claude jsonl transcripts", () => {
    const file = session([
      { type: "user", message: { content: text("fix the bug") } },
      { type: "assistant", message: { content: text("on it") } },
    ]);
    assert.match(claudeJsonlToMarkdown(file), /fix the bug[\s\S]*on it/);
  });

  it("decodes claude project directory encodings", () => {
    assert.equal(
      decodeClaudeProjectsPath("/Users/m/.claude/projects/-Users-mike-code-repo/sess.jsonl"),
      "/Users/mike/code/repo",
    );
  });

  it("takes claude's worktree from the transcript, hyphens intact", () => {
    const file = session([{ cwd: "/w/telescope-v2" }, { cwd: "/w/telescope-v2/Telescope-v2-Remote" }]);
    assert.equal(readClaudeSessionCwd(file), "/w/telescope-v2/Telescope-v2-Remote");
  });

  it("keeps the session's last main-thread model and its tier", () => {
    const row = (model: string, extra = {}) => ({ type: "assistant", message: { model }, ...extra });
    const file = session([
      row("claude-sonnet-5-5"),
      row("claude-opus-5-5", { effort: "medium" }),
      row("claude-haiku-5-5", { isSidechain: true }),
      row("<synthetic>"),
    ]);
    assert.deepEqual(readClaudeSessionModel(file), { model: "claude-opus-5-5", effort: "medium" });
    assert.equal(tierForModel([sandbox().account("claude:test")], "claude", "claude-opus-5-5"), "high");
  });

  it("parses antigravity transcript jsonl", () => {
    const { markdown } = agyTranscriptJsonlToMarkdown(
      [
        { type: "USER_INPUT", content: "<USER_REQUEST>\nImplement SOCKS rotation\n</USER_REQUEST>" },
        { type: "PLANNER_RESPONSE", thinking: "I'll inspect the proxy module.", tool_calls: [{ name: "read_file" }] },
        { type: "GENERIC", content: "Showing lines 1-50 of 200\n1: code" },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    for (const expected of [/Implement SOCKS rotation/, /inspect the proxy module/, /read_file/]) assert.match(markdown, expected);
    assert.doesNotMatch(markdown, /Showing lines/);
  });

  it("reads agy annotation titles", () => {
    const file = join(tempDir(), "annot.pbtxt");
    writeFileSync(file, 'title:"Martin Luk exploration"\n');
    assert.equal(parseAgyAnnotationTitle(file), "Martin Luk exploration");
  });

  it("truncates very long transcripts", () => {
    const out = truncateMarkdown("x".repeat(10_000), 1000);
    assert.ok(out.length < 10_000);
    assert.match(out, /truncated/i);
  });
});
