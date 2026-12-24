import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseOpenCodeHookPayload } from "../src/hooks/normalize.js";
import { waitInstruction } from "../src/hooks/mail-watch.js";
import { withPrivateOpenCodeServer } from "../src/shims/profile-setup.js";
import plugin from "../src/hooks/opencode-plugin.js";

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
    const lease = process.env.HUNGRY_AGENTS_LEASE_ID;
    process.env.HUNGRY_AGENTS_LEASE_ID = "someone-elses";
    process.argv.push("--service");
    try {
      // Any use of the context would throw.
      await plugin.setup({} as never);
    } finally {
      process.argv.pop();
      if (lease === undefined) delete process.env.HUNGRY_AGENTS_LEASE_ID;
      else process.env.HUNGRY_AGENTS_LEASE_ID = lease;
    }
  });

  it("does not tell an opencode parent to run the wait command", () => {
    assert.match(waitInstruction("abc", "opencode"), /woken/);
    assert.match(waitInstruction("abc", "agy"), /agents wait --lease abc/);
  });
});
