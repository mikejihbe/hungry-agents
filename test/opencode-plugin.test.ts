import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { parseOpenCodeHookPayload } from "../src/hooks/normalize.js";
import { waitInstruction } from "../src/hooks/mail-watch.js";
import { withPrivateOpenCodeServer } from "../src/launch/profile-setup.js";
import plugin from "../src/hooks/opencode-plugin.js";
import { ensureHarnessPluginArtifacts, HARNESS_FOOTPRINT } from "../src/launch/harness-footprint.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import type { WindowSpec } from "../src/types.js";
import { mail, sandbox, withEnv } from "./helpers.js";

const FIVE_HOURS: WindowSpec = {
  id: "5h", kind: "rolling", duration_hours: 5, target: 0.9, hard_limit: 0.9, pacing: "none", burst_allowance: 0,
};

describe("opencode", () => {
  it("launches sessions on their own server, leaving other subcommands alone", () => {
    assert.deepEqual(withPrivateOpenCodeServer([]), ["--standalone"]);
    assert.deepEqual(withPrivateOpenCodeServer(["--auto"]), ["--standalone", "--auto"]);
    assert.deepEqual(withPrivateOpenCodeServer(["run", "hi"]), ["run", "--standalone", "hi"]);
    assert.deepEqual(withPrivateOpenCodeServer(["auth", "login"]), ["auth", "login"]);
    assert.deepEqual(withPrivateOpenCodeServer(["--server", "u"]), ["--server", "u"]);
  });

  it("classifies the shell tool from the plugin payload", () => {
    const input = parseOpenCodeHookPayload(
      JSON.stringify({ tool: "shell", args: { command: "ls" }, sessionID: "ses_1" }),
      "PreToolUse",
    );
    assert.equal(input.category, "shell");
    assert.equal(input.shellCommand, "ls");
    assert.equal(input.sessionId, "ses_1");
  });

  it("exports the shape OpenCode 2 loads", () => {
    assert.equal(plugin.id, "hungry-agents");
    assert.equal(typeof plugin.setup, "function");
  });

  it("is loaded by the stub that install writes into OpenCode's plugins", async () => {
    const { paths } = sandbox();
    ensureHarnessPluginArtifacts(paths);
    const stub = HARNESS_FOOTPRINT.opencode.installed(paths).stub.path;
    const loaded = await withEnv({ HUNGRY_AGENTS_DIST: resolve("dist") }, () => import(pathToFileURL(stub).href));
    assert.equal((loaded as { default: typeof plugin }).default.id, "hungry-agents");
  });

  it("stays inert in the shared background server", async () => {
    process.argv.push("--service");
    // Any use of the context would throw.
    await withEnv({ HUNGRY_AGENTS_LEASE_ID: "someone-elses" }, () => plugin.setup({} as never));
    process.argv.pop();
  });

  /** The built plugin, set up for a managed session, with OpenCode's side played by the test. */
  async function loadPlugin(more: { env?: Record<string, string>; sessions?: Record<string, object> } = {}) {
    const s = sandbox();
    const { id } = s.account("opencode:a", { collector: "manual", windows: [FIVE_HOURS] });
    s.save();
    s.quota(id, { "5h": [0.1, 3] });
    const { lease_id } = s.lease(id);
    const hooks: Record<string, (event: object) => Promise<void>> = {};
    const hook = async (name: string, callback: (event: never) => Promise<void>) =>
      void (hooks[name] = callback as (event: object) => Promise<void>);
    const sent: string[] = [];
    const ctx = {
      tool: { hook },
      session: {
        hook,
        get: async ({ sessionID }: { sessionID: string }) => more.sessions?.[sessionID] ?? {},
        synthetic: async ({ text }: { text: string }) => void sent.push(text),
      },
    };
    const env = { ...s.dirs, HUNGRY_AGENTS_LEASE_ID: lease_id, ...more.env };
    const built = (await import(pathToFileURL(resolve("dist/opencode-plugin.mjs")).href)) as { default: typeof plugin };
    await withEnv(env, () => built.default.setup(ctx as never));
    const call = (name: string, event: object) => withEnv(env, () => hooks[name]!(event));
    return {
      ...s,
      accountId: id,
      lease_id,
      sent,
      tool: (command: string) => call("execute.before", { tool: "shell", input: { command } }),
      idle: (sessionID = "ses_1") => call("experimental.idle", { sessionID }),
      /** The system text of one model call. */
      async modelCall(sessionID = "ses_1") {
        const system: { text: string }[] = [];
        await call("context", { sessionID, system });
        return system.map((part) => part.text).join("\n");
      },
      tell: (body: string) => withAgentsStore(s.paths, (agents) => agents.insertMessage(mail("parent", lease_id, body))),
    };
  }

  it("repeats what a session was told on every model call, since OpenCode keeps none of it", async () => {
    const p = await loadPlugin();
    assert.match(await p.modelCall(), /Quota-managed session active/);
    p.tell("also fix the docs");
    for (const text of [await p.modelCall(), await p.modelCall()]) {
      assert.equal(text.match(/Quota-managed session active/g)?.length, 1);
      assert.equal(text.match(/also fix the docs/g)?.length, 1);
    }
  });

  it("keeps a parent's mail from its subagents", async () => {
    const p = await loadPlugin({ sessions: { ses_sub: { parentID: "ses_1" } } });
    p.tell("also fix the docs");
    assert.equal(await p.modelCall("ses_sub"), "");
    assert.match(await p.modelCall(), /also fix the docs/);
  });

  it("stops a denied tool, and passes a tool's warning to the model once", async () => {
    const p = await loadPlugin();
    await p.modelCall();
    p.quota(p.accountId, { "5h": [0.88, 3] });
    await p.tool("ls");
    for (const text of [await p.modelCall(), await p.modelCall()]) assert.equal(text.match(/drain watermark/g)?.length, 1);
    p.quota(p.accountId, { "5h": [0.905, 3] });
    await assert.rejects(p.tool("npm test"), /Blocked/);
  });

  it("stops the tool when the hook cannot answer", async () => {
    const p = await loadPlugin({ env: { HUNGRY_AGENTS_NODE: "/nonexistent/node" } });
    await assert.rejects(p.tool("ls"), /Quota check failed/);
  });

  it("holds a headless run open until its child reports", async () => {
    const p = await loadPlugin({ env: { HUNGRY_AGENTS_OPENCODE_MODE: "run" } });
    const child = p.lease("opencode:a", { parent_lease_id: p.lease_id }).lease_id;
    withAgentsStore(p.paths, (agents) =>
      agents.upsertSpawn({
        spawn_id: "s1",
        root_lease_id: p.lease_id,
        parent_lease_id: p.lease_id,
        child_lease_id: child,
        spawn_seq: 1,
        terminal_backend: "hooks_only",
      }),
    );
    setTimeout(
      () => withAgentsStore(p.paths, (agents) => agents.insertMessage(mail(child, p.lease_id, "poem done", { kind: "result" }))),
      300,
    );
    await p.idle();
    assert.match(p.sent.join("\n"), /poem done/);
  });

  it("reports a session's quota error at idle, so it can move", async () => {
    const error = { name: "FreeUsageLimitError", message: "Usage limit reached" };
    const p = await loadPlugin({ sessions: { ses_1: { error } } });
    await p.idle();
    assert.equal(p.store.getLease(p.lease_id)?.state, "ROLLING_OVER");
  });

  it("does not tell an opencode parent to run the wait command", () => {
    assert.match(waitInstruction("abc", "opencode"), /woken/);
    assert.match(waitInstruction("abc", "agy"), /agents wait --lease abc/);
  });
});
