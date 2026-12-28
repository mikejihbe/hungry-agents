/** What Codex does differently: its launch files, hook events, arguments, quota and transcripts. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "smol-toml";
import { codexReadings } from "../src/collectors/codex.js";
import { readHookReceipts } from "../src/hooks/receipts.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { readLatestUsageFromTranscriptSync } from "../src/overage/transcript.js";
import { codexRolloutToMarkdown } from "../src/session/cross-provider-resume.js";
import { readSessionTask, rotatedArgs } from "../src/session/rotation.js";
import { mail, sandbox, writeJson, writeJsonLines } from "./helpers.js";

/** Records its arguments, and answers the app-server calls a launch makes. */
const FAKE_CODEX = (log: string) => `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const note = (entry) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
if (args[0] !== "app-server") return note({ args, home: process.env.CODEX_HOME });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "config/batchWrite") note({ trusted: params.edits[0].value });
  const hooks = [
    { key: "ours", source: "user", trustStatus: "untrusted", currentHash: "a", command: '"node" "run" hook --harness codex --event Stop' },
    { key: "theirs", source: "user", trustStatus: "untrusted", currentHash: "b", command: "their-hook" },
    { key: "approved", source: "user", trustStatus: "untrusted", currentHash: "sha256:yes", command: "my-hook" },
    { key: "switched-off", source: "user", trustStatus: "untrusted", currentHash: "sha256:off", command: "off-hook" },
    { key: "project", source: "project", trustStatus: "untrusted", currentHash: "c", command: '"x" hook --harness codex ' },
  ];
  process.stdout.write(JSON.stringify({ id, result: method === "hooks/list" ? { data: [{ hooks }] } : {} }) + "\\n");
});
`;

/** What these tests read of the profile layer we write. */
interface Layer {
  personality: string;
  model_reasoning_effort: string;
  mcp_servers: Record<string, { command: string; env_vars: string[] }>;
  hooks?: object;
}

describe("a codex launch", () => {
  it("gets our hooks and profile, keeps the user's hooks, and trusts ours and the approved", () => {
    const s = sandbox();
    const account = s.account("codex:a");
    const home = join(account.profile_dir!, "codex");
    // A folder of ours recorded on the account, as `login grok` does, still gets the user's config.
    account.env["CODEX_HOME"] = home;
    const theirs = { hooks: [{ type: "command", command: "their-hook" }] };
    writeJson(join(home, "hooks.json"), { hooks: { Stop: [theirs] } });
    s.save();
    s.quota(account.id, { "5h": [0.1, 1], "7d": [0.1, 100] });
    const log = join(s.tmp, "codex.log");
    s.fakeCli("codex", FAKE_CODEX(log));
    writeJson(join(s.tmp, ".codex", "AGENTS.md"), "mine");
    writeFileSync(
      join(s.tmp, ".codex", "config.toml"),
      'personality = "dry"\nmodel_reasoning_effort = "xhigh"\n[mcp_servers.mine]\ncommand = "m"\n[hooks.state.x]\ntrusted_hash = "sha256:yes"\n[hooks.state.y]\ntrusted_hash = "sha256:off"\nenabled = false\n',
    );

    const launch = () => s.run("session", ["--cli", "codex", "--", "exec", "hello"]);
    assert.equal(launch().status, 0);
    assert.equal(launch().status, 0);

    const rows = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    // Ours, and those the user trusted in their own config, as they left them.
    assert.deepEqual(rows.find((r) => r.trusted)!.trusted, {
      ours: { trusted_hash: "a" },
      approved: { trusted_hash: "sha256:yes" },
      "switched-off": { trusted_hash: "sha256:off", enabled: false },
    });
    const session = rows.find((r) => r.args)!;
    assert.equal(session.home, home);
    assert.ok(existsSync(join(home, "AGENTS.md")), "the user's instructions come along");
    assert.deepEqual(session.args, [
      "--no-daemon", "--profile", "hungry-agents", "--model", "gpt-6.2-sol",
      "--dangerously-bypass-approvals-and-sandbox", "exec", "hello",
    ]);

    const stop = JSON.parse(readFileSync(join(home, "hooks.json"), "utf8")).hooks.Stop;
    assert.equal(stop.length, 2, "a second launch must not add ours again");
    assert.deepEqual(stop[0], theirs);
    const layer = parse(readFileSync(join(home, "hungry-agents.config.toml"), "utf8")) as unknown as Layer;
    assert.deepEqual(
      [layer.personality, layer.model_reasoning_effort, layer.mcp_servers["mine"]!.command, layer.hooks],
      ["dry", "medium", "m", undefined],
    );
    assert.ok(layer.mcp_servers["hungry-agents"]!.env_vars.includes("HUNGRY_AGENTS_LEASE_ID"));
    assert.ok(existsSync(join(home, "rules", "hungry-agents.rules")));
  });
});

describe("codex hooks", () => {
  it("acts on a failed model request and ignores one that worked", () => {
    const s = sandbox();
    s.account("codex:a");
    s.save();
    const lease = s.lease("codex:a").lease_id;

    assert.equal(s.hook("codex", "StopFailure", lease, { status: "completed", error: null }).stdout, "");
    assert.equal(s.store.getLease(lease)!.state, "ACTIVE");
    s.hook("codex", "StopFailure", lease, { status: "failed", error: "You’ve hit your usage limit. Try again later." });
    assert.equal(s.store.getLease(lease)!.state, "ROLLING_OVER");
    assert.ok(readHookReceipts(s.paths, lease).some((r) => r.event === "StopFailure"));
  });

  it("keeps the turn open until a child reports", () => {
    const s = sandbox();
    s.account("codex:a");
    s.save();
    const parent = s.lease("codex:a");
    withAgentsStore(s.paths, (agents) => {
      agents.upsertSpawn({
        spawn_id: "s1",
        root_lease_id: parent.lease_id,
        parent_lease_id: parent.lease_id,
        child_lease_id: "kid",
        spawn_seq: 1,
        terminal_backend: "hooks_only",
      });
      agents.insertMessage(
        mail("kid", parent.lease_id, "child says hi", { kind: "result", root_lease_id: parent.lease_id }),
      );
    });
    const reply = JSON.parse(s.hook("codex", "Stop", parent.lease_id, {}).stdout);
    assert.equal(reply.decision, "block");
    assert.match(reply.reason, /child says hi/);
  });
});

describe("codex arguments", () => {
  const moves: [string, string[], string[]][] = [
    ["interactive", ["fix it"], ["carry on"]],
    ["headless", ["exec", "fix it"], ["exec", "carry on"]],
    ["after a boolean flag", ["--search", "fix it"], ["--search", "carry on"]],
    ["after a value flag", ["-m", "gpt-6-luna"], ["-m", "gpt-6-luna", "carry on"]],
    ["resumed", ["resume", "01a2", "fix it"], ["carry on"]],
    ["resumed headless", ["exec", "resume", "--last"], ["exec", "carry on"]],
  ];
  for (const [name, args, after] of moves) {
    it(`carries on a session that was ${name}`, () => {
      assert.deepEqual(rotatedArgs(readSessionTask("codex", args), "codex", "carry on"), after);
    });
  }
});

describe("codex quota", () => {
  const account = () => sandbox().account("codex:a");
  const window = (usedPercent: number, windowDurationMins: number) => ({
    usedPercent,
    windowDurationMins,
    resetsAt: 2_000_000_000,
  });

  it("names windows by their length, and reads a missing one as unused", () => {
    const found = codexReadings(account(), { rateLimits: { primary: window(40, 10_080) } });
    assert.deepEqual(
      found.readings.map((r) => [r.window_id, r.utilization]),
      [["5h", 0], ["7d", 0.4]],
    );
  });

  it("reads a reached limit as spent and credits as paid usage", () => {
    const found = codexReadings(account(), {
      rateLimits: {
        primary: window(40, 300),
        rateLimitReachedType: "rate_limit_reached",
        credits: { hasCredits: true, unlimited: false },
      },
    });
    assert.deepEqual(found.readings.map((r) => r.utilization), [1, 1]);
    assert.equal(found.extra_usage_enabled, true);
  });
});

describe("a codex rollout", () => {
  const message = (role: string, text: string) => ({
    type: "response_item",
    payload: { type: "message", role, content: [{ text }] },
  });
  const rows = [
    { type: "session_meta", payload: { cwd: "/work" } },
    message("developer", "rules"),
    message("user", "<environment_context>"),
    { type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high" } },
    message("user", "do it"),
    message("assistant", "done"),
    {
      type: "event_msg",
      timestamp: "t1",
      payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 5 } } },
    },
  ];

  it("becomes a transcript of what was said", () => {
    const found = codexRolloutToMarkdown(rows.map((r) => JSON.stringify(r)).join("\n"));
    assert.equal(found.markdown, "### User\n\ndo it\n\n### Assistant\n\ndone");
    assert.deepEqual([found.worktreePath, found.model, found.effort], ["/work", "gpt-6.2-sol", "high"]);
  });

  it("says what the last request used", () => {
    const s = sandbox();
    mkdirSync(s.tmp, { recursive: true });
    const turn = readLatestUsageFromTranscriptSync(writeJsonLines(join(s.tmp, "rollout.jsonl"), rows));
    assert.deepEqual(turn, {
      message_id: "t1",
      model: "gpt-6.2-sol",
      usage: { input: 90, output: 5, cache_write: 0, cache_read: 10 },
    });
  });
});
