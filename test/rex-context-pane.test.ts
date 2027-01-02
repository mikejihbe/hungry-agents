import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { tempDir } from "./helpers.js";
import {
  fileUrl,
  formatContextPane,
  renderContextPaneAnsi,
  renderContextPaneFile,
  runContextPaneViewer,
  terminalLink,
} from "../src/orchestration/terminal-backends/rex-context-pane.js";

describe("rex context pane links", () => {
  it("wraps labels in OSC 8 hyperlinks", () => {
    const raw = terminalLink("https://linear.app/acme/issue/H-1", "H-1");
    assert.match(raw, /^\u001b\]8;;https:\/\/linear\.app\/acme\/issue\/H-1\u001b\\H-1\u001b\]8;;\u001b\\$/);
  });

  it("formats ticket, summary, and file refs", () => {
    const lines = formatContextPane({
      ticket_id: "HERALD-91",
      ticket_url: "https://linear.app/example/issue/HERALD-91",
      summary: "Name Rex tabs from spawn prompts.",
      links: [
        { label: "TERMINAL-BACKENDS.md", href: fileUrl("/repo/docs/TERMINAL-BACKENDS.md") },
      ],
    });
    assert.deepEqual(lines.length, 3);
    assert.match(lines[0]!, /HERALD-91/);
    assert.equal(lines[1], "Name Rex tabs from spawn prompts.");
    assert.match(lines[2]!, /file:\/\/\/repo\/docs\/TERMINAL-BACKENDS\.md/);
  });

  it("truncates long summaries to one line", () => {
    const lines = formatContextPane({
      summary: "word ".repeat(40).trim(),
    });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /…$/);
  });

  it("renderContextPaneAnsi homes the cursor and skips blank spacer lines", () => {
    const raw = renderContextPaneAnsi({
      ticket_id: "H-1",
      ticket_url: "https://example.test/H-1",
      summary: "Do the thing",
      links: [{ label: "doc", href: "file:///tmp/doc.md" }],
    });
    assert.match(raw, /\u001b\[3J\u001b\[2J\u001b\[H\u001b\[1;33m/);
    assert.doesNotMatch(raw, /\n\n/);
    assert.match(raw, /Do the thing/);
  });

  it("renderContextPaneFile reads JSON from disk", () => {
    const dir = tempDir();
    const file = join(dir, "ctx.json");
    writeFileSync(file, JSON.stringify({ ticket_id: "T", summary: "From file" }));
    assert.match(renderContextPaneFile(file), /From file/);
  });

  it("runContextPaneViewer prints the context file or errors when missing", () => {
    const dir = tempDir();
    const file = join(dir, "ctx.json");
    writeFileSync(file, JSON.stringify({ summary: "Stdout pane" }));
    assert.equal(runContextPaneViewer(["node", "viewer", file], { idle: false }), 0);
    assert.equal(runContextPaneViewer(["node", "viewer"], { idle: false }), 2);
  });
});