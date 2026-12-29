import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { sandbox, writeJsonLines } from "./helpers.js";

const SESSION = "b0361f4e-53b4-4222-bce4-d5a18fc4323c";

/** An agy session on disk, one agy and one claude account, and fake CLIs. */
function setup(used: { agy: number; claude: number }) {
  const s = sandbox();
  for (const cli of ["agy", "claude"] as const) {
    const { id, windows } = s.account(`${cli}:default`, { collector: "manual" });
    s.quota(id, Object.fromEntries(windows.map((w) => [w.id, [used[cli], 1]])));
  }
  s.save();
  const logs = join(s.tmp, ".gemini", "antigravity-cli", "brain", SESSION, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  writeJsonLines(join(logs, "transcript_full.jsonl"), [{ type: "USER_INPUT", content: "fix the bug" }]);

  const launched = join(s.tmp, "launched");
  // Every harness CLI is faked, so the search never runs a real one.
  for (const cli of ["agy", "claude"]) s.fakeCli(cli, `#!/bin/sh\necho ${cli} >> "${launched}"\n`);
  for (const cli of ["grok", "opencode"]) s.fakeCli(cli, "#!/bin/sh\nexit 1\n");
  const launches = () => (existsSync(launched) ? readFileSync(launched, "utf8").trim().split("\n") : []);
  return { ...s, launches };
}

describe("resume-session routing", () => {
  for (const [name, agy, args, expected] of [
    ["stays on the session's harness while it has quota", 0.1, [], "agy"],
    ["moves to another harness when the session's own is spent", 0.99, [], "claude"],
    ["finds an agy session when --cli asks for claude", 0.1, ["--cli", "claude"], "claude"],
  ] as const) {
    it(name, () => {
      const t = setup({ agy, claude: 0.1 });
      const res = t.cli("resume-session", SESSION, ...args);
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(t.launches(), [expected]);
    });
  }

  it("names the claude session it opens after the one it continues", () => {
    const t = setup({ agy: 0.99, claude: 0.1 });
    const annotations = join(t.tmp, ".gemini", "antigravity-cli", "annotations");
    mkdirSync(annotations, { recursive: true });
    writeFileSync(join(annotations, `${SESSION}.pbtxt`), 'title:"Fix login redirect"');
    const seen = join(t.tmp, "seen");
    t.fakeCli("claude", `#!/bin/sh\nprintf '%s|' "$@" > "${seen}"\n`);
    const res = t.cli("resume-session", SESSION);
    assert.equal(res.status, 0, res.stderr);
    const args = readFileSync(seen, "utf8");
    assert.match(args, /\|Fix login redirect\n\nContinue where the imported session left off\./);
    assert.match(args, /\|--name\|Fix login redirect\|/);
  });

  it("--dry-run --json reports what it found and starts nothing", () => {
    const t = setup({ agy: 0.1, claude: 0.1 });
    const res = t.cli("resume-session", SESSION, "--dry-run", "--json");
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.deepEqual(
      [report.session_id, report.source_cli, report.parent_lease_id, report.dry_run],
      [SESSION, "agy", null, true],
    );
    assert.match(readFileSync(report.import_file, "utf8"), /fix the bug/);
    assert.doesNotMatch(res.stderr, /Located|Dry-run/);
    assert.deepEqual(t.launches(), []);
    assert.match(t.cli("resume-session", SESSION, "--dry-run").stderr, /Located agy session b0361f4e-53b…[\s\S]*Dry-run complete/);
  });

  it("attaches to a parent, and reports a launch that failed", () => {
    const t = setup({ agy: 0.1, claude: 0.1 });
    const parent = t.lease("claude:default").lease_id;
    const seen = join(t.tmp, "seen");
    t.fakeCli("agy", `#!/bin/sh\necho "$HUNGRY_AGENTS_PARENT_LEASE_ID $*" > "${seen}"\nexit 3\n`);
    const res = t.cli("resume-session", SESSION, "--parent-lease", parent.slice(0, 8));
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Attaching as a child of[\s\S]*last attempt: agy account agy:default, exit 3/);
    const launched = readFileSync(seen, "utf8");
    assert.ok(launched.startsWith(parent), launched);
    assert.match(launched, /You are a child of an orchestration parent/);
  });

  it("refuses a parent or session it does not know", () => {
    const t = setup({ agy: 0.1, claude: 0.1 });
    const lease = t.lease("claude:default").lease_id;
    for (const [args, why] of [
      [[SESSION, "--parent-lease", "nope"], /Parent lease/],
      [[lease, "--parent-lease", lease], /cannot be the same lease id/],
      [[lease], /is a Hungry Agents lease id[\s\S]*No session/],
    ] as const) {
      const res = t.cli("resume-session", ...args);
      assert.equal(res.status, 1);
      assert.match(res.stderr, why);
    }
  });

  it("waits, saying when, if no account has quota", { timeout: 30_000 }, async () => {
    const t = setup({ agy: 0.99, claude: 0.99 });
    const waiting = spawn(process.execPath, [resolve("dist/cli.mjs"), "resume-session", SESSION], {
      cwd: t.tmp,
      env: t.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let said = "";
    for await (const chunk of waiting.stderr) {
      said += chunk;
      if (/checking again.*\n/.test(said)) waiting.kill();
    }
    assert.match(said, /agy:default: window/);
    assert.match(said, /claude:default: window/);
    assert.match(said, /no quota available, checking again in 1h0\dm at .*[AP]M \S+ when \S+ regains quota/);
    assert.deepEqual(t.launches(), []);
  });
});
