import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { parseOpenCodeHookPayload } from "../src/hooks/normalize.js";
import { waitInstruction } from "../src/hooks/mail-watch.js";
import { withPrivateOpenCodeServer } from "../src/shims/profile-setup.js";
import plugin from "../src/hooks/opencode-plugin.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { mail, sandbox, withEnv } from "./helpers.js";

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

  it("stays inert in the shared background server", async () => {
    process.argv.push("--service");
    // Any use of the context would throw.
    await withEnv({ HUNGRY_AGENTS_LEASE_ID: "someone-elses" }, () => plugin.setup({} as never));
    process.argv.pop();
  });

  it("repeats what a session was told on every model call, since OpenCode keeps none of it", async () => {
    const s = sandbox();
    s.account("opencode:a", { collector: "manual" });
    s.save();
    const { lease_id } = s.lease("opencode:a");
    const hooks: Record<string, (event: never) => Promise<void>> = {};
    const hook = async (name: string, callback: (event: never) => Promise<void>) => void (hooks[name] = callback);
    const built = (await import(pathToFileURL(resolve("dist/opencode-plugin.mjs")).href)) as { default: typeof plugin };
    await withEnv({ ...s.dirs, HUNGRY_AGENTS_LEASE_ID: lease_id }, async () => {
      await built.default.setup({ tool: { hook }, session: { hook, get: async () => ({}) } } as never);
      const modelCall = async () => {
        const system: { text: string }[] = [];
        await hooks.context!({ sessionID: "ses_1", system } as never);
        return system.map((part) => part.text).join("\n");
      };
      assert.match(await modelCall(), /Quota-managed session active/);
      withAgentsStore(s.paths, (agents) => agents.insertMessage(mail("parent", lease_id, "also fix the docs")));
      for (const call of [await modelCall(), await modelCall()]) {
        assert.equal(call.match(/Quota-managed session active/g)?.length, 1);
        assert.equal(call.match(/also fix the docs/g)?.length, 1);
      }
    });
  });

  it("does not tell an opencode parent to run the wait command", () => {
    assert.match(waitInstruction("abc", "opencode"), /woken/);
    assert.match(waitInstruction("abc", "agy"), /agents wait --lease abc/);
  });
});
