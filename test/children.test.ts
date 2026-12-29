/** Children from start to finish through the built programs, with no terminal backend. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runSpawn, type SpawnResult } from "../src/orchestration/spawn.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { HARNESS_BINARY_NAMES, type HarnessId } from "../src/types.js";
import { sandbox, withEnv, fakeProgram, tempDir } from "./helpers.js";

const fakeRex = fakeProgram(tempDir(), "rex", readFileSync(resolve("test/fixtures/fake-rex.mjs"), "utf8"));

const CLI = JSON.stringify(resolve("dist/cli.mjs"));

/** A harness that does its task by reporting back. */
const WORKER = `#!${process.execPath}
const { spawnSync } = require("node:child_process");
console.log("worker argv: " + process.argv.slice(2).join(" "));
const post = [${CLI}, "agents", "post", "--kind", "result", "--outcome", "succeeded", "--body", "poem done"];
process.exit(spawnSync(process.execPath, post, { stdio: "inherit" }).status);
`;

function parentOf(cli: HarnessId) {
  const s = sandbox();
  const account = s.account(`${cli}:a`, { collector: "manual" });
  s.quota(account.id, Object.fromEntries(account.windows.map((w) => [w.id, [0.1, 3]])));
  s.save();
  s.fakeCli(HARNESS_BINARY_NAMES[cli], WORKER);
  const parent = s.lease(account.id).lease_id;
  const as = (leaseId: string, ...args: string[]) =>
    s.run("cli", args, { env: { HUNGRY_AGENTS_LEASE_ID: leaseId, HUNGRY_AGENTS_QUIET: "1" } });
  return { ...s, parent, as };
}

const until = async (what: string, done: () => boolean) => {
  for (const deadline = Date.now() + 15_000; !done(); await delay(50)) assert.ok(Date.now() < deadline, what);
};

describe("a child session", () => {
  for (const cli of ["claude", "agy", "grok", "opencode", "codex"] as const) {
    it(`starts, reports, can be read and is closed: ${cli}`, async () => {
      const s = parentOf(cli);
      const spawned = s.as(s.parent, "spawn", "--cli", cli, "--prompt", "write a poem", "--detach", "--json");
      assert.equal(spawned.status, 0, spawned.stderr);
      const result = JSON.parse(spawned.stdout) as SpawnResult;
      const child = result.child_lease_id!;
      assert.deepEqual([result.terminal_backend, s.store.getLease(child)?.parent_lease_id], ["hooks_only", s.parent]);
      assert.equal(result.next_step === undefined, cli === "claude", "only claude is woken by a hook here");

      await until("child never ended", () => s.store.getLease(child)?.state === "EXITED");
      const [mail] = withAgentsStore(s.paths, (agents) => agents.listPendingForHook(s.parent));
      assert.deepEqual([mail?.kind, mail?.body, mail?.from_lease_id], ["result", "poem done", child]);
      assert.match(s.as(s.parent, "agents", "tail", "--child", child).stdout, /worker argv: [\s\S]*write a poem/);
      assert.equal(s.as(s.parent, "agents", "close", "--child", child).status, 0);
    });
  }

  it("runs in the foreground without --detach, and gives no child when it fails", () => {
    const s = parentOf("claude");
    for (const [code, ok] of [[0, true], [3, false]] as const) {
      s.fakeCli("claude", `#!/bin/sh\nexit ${code}\n`);
      const res = s.as(s.parent, "spawn", "--cli", "claude", "--prompt", "hi", "--json");
      const result = JSON.parse(res.stdout) as SpawnResult;
      assert.deepEqual([result.ok, result.detached, result.interactive], [ok, false, false]);
      assert.equal(result.child_lease_id !== null, ok);
      assert.equal(result.spawn_id !== null, ok);
    }
  });

  it("is refused before it starts when it could not run", async () => {
    const s = parentOf("claude");
    const rex = { HUNGRY_AGENTS_REX_BIN: fakeRex };
    const refused: [Partial<Parameters<typeof runSpawn>[0]>, RegExp][] = [
      [{ parent_lease_id: undefined }, /requires HUNGRY_AGENTS_LEASE_ID/],
      [{ parent_lease_id: "nope" }, /Parent lease "nope" not found/],
      [{ terminal_backend: "rex", detach: false }, /"rex" cannot be used with --detach=false/],
      [{ terminal_backend: "internal" }, /"internal" requires --detach/],
      [{ terminal_backend: "cmux" }, /"cmux" is not available/],
      [{ cli: "grok" }, /No eligible account for tier "low" cli=grok/],
    ];
    for (const [opts, why] of refused) {
      const spawning = withEnv({ ...s.dirs, ...rex }, () =>
        runSpawn({ parent_lease_id: s.parent, tier: "low", prompt: "hi", ...opts }, s.paths),
      );
      await assert.rejects(spawning, why);
    }
    assert.deepEqual(s.store.listAllLeases().map((l) => l.lease_id), [s.parent]);
  });

  it("exchanges mail only with its own parent and children", () => {
    const s = parentOf("claude");
    const child = s.lease("claude:a", { parent_lease_id: s.parent }).lease_id;
    const stranger = s.lease("claude:a").lease_id;
    const send = (to: string) => s.as(s.parent, "agents", "send", "--to", to, "--body", "also the docs");
    assert.equal(send(child).status, 0);
    assert.notEqual(send(stranger).status, 0);
    const inbox = (id: string) => withAgentsStore(s.paths, (agents) => agents.listPendingForHook(id).map((m) => m.body));
    assert.deepEqual([inbox(child), inbox(stranger)], [["also the docs"], []]);

    const noOutcome = s.as(child, "agents", "post", "--kind", "result", "--body", "done");
    assert.notEqual(noOutcome.status, 0);
    assert.match(noOutcome.stderr, /--outcome/);
  });
});

test("the MCP server answers in both framings and runs tools", () => {
  const s = parentOf("claude");
  const child = s.lease("claude:a", { parent_lease_id: s.parent }).lease_id;
  const requests = [
    { id: 1, method: "initialize", params: {} },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "children_status", arguments: {} } },
    { id: 4, method: "tools/call", params: { name: "no_such_tool", arguments: {} } },
  ].map((r) => JSON.stringify({ jsonrpc: "2.0", ...r }));
  const serve = (input: string) => s.run("mcp", [], { input, env: { HUNGRY_AGENTS_LEASE_ID: s.parent } }).stdout;

  const byLine = serve(requests.map((r) => `${r}\n`).join("")).trim().split("\n");
  const byHeader = serve(requests.map((r) => `Content-Length: ${Buffer.byteLength(r)}\r\n\r\n${r}`).join(""))
    .split(/Content-Length: \d+\r\n\r\n/)
    .slice(1);
  for (const replies of [byLine, byHeader]) {
    const byId = new Map(replies.map((r) => JSON.parse(r)).map((r) => [r.id, r.result]));
    assert.equal(byId.size, 4);
    assert.equal(byId.get(1).serverInfo.name, "hungry-agents");
    assert.ok(byId.get(2).tools.some((t: { name: string }) => t.name === "spawn_child"));
    assert.ok(byId.get(3).content[0].text.includes(child));
    assert.equal(byId.get(4).isError, true);
  }
});
