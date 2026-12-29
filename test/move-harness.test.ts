/** A whole account move to another harness, with fake CLIs standing in for both. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, it } from "node:test";
import { withAgentsStore } from "../src/orchestration/db.js";
import { sandbox } from "./helpers.js";

const SESSION = "6c0e8a52-1111-4222-8333-944455556666";

describe("moving a restricted session to another harness", () => {
  it("keeps one prompt, and tells the new session and its parent what is not enforced", async () => {
    const s = sandbox();
    const claude = s.account("claude:a");
    const grok = s.account("grok:b");
    s.save();
    s.quota(claude.id, { "5h": [0.1, 1], "7d": [0.05, 1] });
    s.quota(grok.id, Object.fromEntries(grok.windows.map((w) => [w.id, [0.5, 100]])));

    const before = join(s.tmp, "claude.json");
    const after = join(s.tmp, "grok.json");
    // Records its args, asks to move, ends its turn and waits to be stopped.
    s.fakeCli(
      "claude",
      `#!${process.execPath}
const { execFileSync } = require("node:child_process");
require("node:fs").writeFileSync(${JSON.stringify(before)}, JSON.stringify(process.argv.slice(2)));
const projects = require("node:path").join(process.env.CLAUDE_CONFIG_DIR, "projects", "p");
require("node:fs").mkdirSync(projects, { recursive: true });
require("node:fs").writeFileSync(require("node:path").join(projects, "${SESSION}.jsonl"), ${JSON.stringify(
        [
          { type: "user", message: { content: "original task" } },
          { type: "ai-title", aiTitle: "Fix login redirect" },
        ].map((row) => JSON.stringify(row)).join("\n"),
      )});
const run = (program, args, input) =>
  execFileSync(process.execPath, [program, ...args], { input, stdio: ["pipe", "ignore", "inherit"] });
setTimeout(() => {
  run(${JSON.stringify(resolve("dist", "cli.mjs"))}, ["handoff", "--move", "--summary", "half done"]);
  run(${JSON.stringify(resolve("dist", "hook.mjs"))}, ["--harness", "claude", "--event", "Stop"], ${JSON.stringify(JSON.stringify({ session_id: SESSION }))});
}, 1000);
setInterval(() => {}, 1000);
`,
    );
    s.fakeCli(
      "grok",
      `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(after)}, JSON.stringify(process.argv.slice(2)));
`,
    );

    const parent = s.lease(claude.id);
    const res = s.cli(
      "spawn", "--cli", "claude", "--parent-lease", parent.lease_id, "--terminal-backend", "hooks_only",
      "--interactive", "--detach", "--prompt", "original task", "--", "--disallowedTools", "Bash",
    );
    assert.equal(res.status, 0, res.stderr);

    for (let i = 0; i < 150 && !existsSync(after); i++) await delay(200);
    assert.ok(existsSync(after), "the session never reached grok");
    await delay(200);

    const first = JSON.parse(readFileSync(before, "utf8")) as string[];
    assert.deepEqual(first.slice(first.indexOf("original task")), ["original task", "--disallowedTools", "Bash"]);

    const second = JSON.parse(readFileSync(after, "utf8")) as string[];
    const prompts = second.filter((a) => a.includes("original task"));
    assert.equal(prompts.length, 1, second.join(" | "));
    assert.match(prompts[0]!, /`--disallowedTools Bash`.*nothing enforces them/s);
    assert.ok(!second.includes("--disallowedTools"));
    // grok has no naming flag, so the name it keeps leads the prompt it is titled from.
    assert.ok(prompts[0]!.startsWith("Fix login redirect\n\nContinue this task."), prompts[0]);

    const notes = withAgentsStore(s.paths, (agents) => agents.listPendingForHook(parent.lease_id)).map((m) => m.body);
    assert.ok(
      notes.some((n) => n === "Moved to grok:b. Not enforced on grok: `--disallowedTools Bash`, from its claude launch."),
      notes.join(" | "),
    );
  });
});
