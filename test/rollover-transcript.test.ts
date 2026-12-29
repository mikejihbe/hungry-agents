/** The transcript a session takes with it when it moves. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { exportSession } from "../src/session/rotation.js";
import { sandbox, withEnv, writeJsonLines } from "./helpers.js";

const SESSION = "0e0e0e0e-1111-4222-8333-444444444444";

/** A claude lease and a grok account whose CLI records that it was run. */
function moving() {
  const s = sandbox();
  const claude = s.account("claude:work");
  s.account("grok:work");
  const ran = join(s.tmp, "grok-ran");
  s.fakeCli("grok", `#!/bin/sh\n: > "${ran}"\nexit 1\n`);
  const lease = { ...s.lease(claude.id), harness_session_id: SESSION };
  const exported = () =>
    withEnv({ HOME: s.tmp, PATH: s.env["PATH"]! }, () => exportSession(s.config, s.paths, lease).transcript);
  return { s, claude, exported, grokRan: () => existsSync(ran) };
}

const write = (file: string, row: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  writeJsonLines(file, [row]);
};

const turn = (text: string) => ({ type: "user", message: { role: "user", content: text } });

describe("exporting at rollover", () => {
  it("reads the session's own harness and runs no other", async () => {
    const t = moving();
    write(join(t.claude.profile_dir, "projects", "p", `${SESSION}.jsonl`), turn("own words"));
    const file = await t.exported();
    assert.match(readFileSync(file!, "utf8"), /own words/);
    assert.equal(t.grokRan(), false);
  });

  it("searches the other harnesses when its own has no such session", async () => {
    const t = moving();
    const codex = t.s.account("codex:work");
    write(join(codex.profile_dir, "codex", "sessions", `rollout-${SESSION}.jsonl`), {
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "from codex" }] },
    });
    const file = await t.exported();
    assert.match(readFileSync(file!, "utf8"), /from codex/);
  });
});
