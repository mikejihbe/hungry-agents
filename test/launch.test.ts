/** The command line and environment each harness starts with. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { buildInteractiveArgs } from "../src/harness/argv.js";
import { sharedMcpPath } from "../src/mcp/shared.js";
import { childPrompt } from "../src/orchestration/spawn.js";
import { childWindowLabel } from "../src/orchestration/terminal-backends/rex.js";
import { prepareSessionLaunch, readSessionLaunch, readSessionTask, rotatedArgs, sessionPromptArgs } from "../src/session/launch-request.js";
import { resolveDistBundlePaths } from "../src/launch/harness-artifacts.js";
import { ensureHarnessPluginArtifacts } from "../src/launch/harness-footprint.js";
import { prepareSessionLaunchConfig } from "../src/launch/profile-setup.js";
import type { AccountSpec, ModelTierSpec } from "../src/types.js";
import { type Sandbox, sandbox, writeJson } from "./helpers.js";

function launch(
  accountId: string,
  more: { account?: Partial<AccountSpec>; model?: Partial<ModelTierSpec>; argv?: string[]; env?: NodeJS.ProcessEnv; before?: (s: Sandbox, profile: string) => void } = {},
) {
  const s = sandbox();
  const account = s.account(accountId, more.account);
  ensureHarnessPluginArtifacts(s.paths);
  more.before?.(s, account.profile_dir!);
  const launched = prepareSessionLaunchConfig({
    account,
    modelSpec: { ...account.models.medium!, ...more.model },
    lease: s.lease(account.id),
    handoffFilePath: join(s.tmp, "handoff.md"),
    userArgv: more.argv ?? [],
    paths: s.paths,
    baseEnv: { HOME: s.tmp, ...more.env },
  });
  return { ...s, ...launched, profile: account.profile_dir! };
}

describe("buildInteractiveArgs", () => {
  it("seeds each TUI with its own interactive-prompt syntax, or nothing", () => {
    for (const [cli, args] of [
      ["claude", ["hi"]],
      ["grok", ["hi"]],
      ["cursor", ["hi"]],
      ["agy", ["-i", "hi"]],
      ["opencode", ["--prompt", "hi"]],
      ["codex", ["hi"]],
    ] as const) {
      assert.deepEqual(buildInteractiveArgs(cli, "hi"), args);
      assert.deepEqual(buildInteractiveArgs(cli, ""), []);
    }
  });
});

describe("interactive launches with the caller's own harness args", () => {
  it("keeps them, after the prompt so that a flag taking many values cannot swallow it", () => {
    const extra = ["--resume", "abc", "--disallowedTools", "Bash"];
    assert.deepEqual(buildInteractiveArgs("claude", "hi", extra), ["hi", ...extra]);
    assert.deepEqual(buildInteractiveArgs("agy", "hi", extra), ["-i", "hi", ...extra]);
    assert.deepEqual(buildInteractiveArgs("claude", "", extra), extra);
  });

  it("lets a permission flag stand in place of the bypass", () => {
    const argv = buildInteractiveArgs("claude", "hi", ["--permission-mode", "plan"]);
    const { finalArgv } = launch("claude:personal", { argv });
    assert.ok(!finalArgv.includes("--dangerously-skip-permissions"));
    assert.equal(finalArgv[finalArgv.indexOf("--permission-mode") + 1], "plan");
  });

  it("replaces the prompt, not adds a second one, when the session moves accounts", () => {
    for (const cli of ["claude", "grok"] as const) {
      const task = readSessionTask(cli, buildInteractiveArgs(cli, "old", ["--permission-mode", "plan"]));
      assert.deepEqual(rotatedArgs(task, cli, "new"), ["new", "--permission-mode", "plan"]);
    }
  });
});

describe("prepareSessionLaunchConfig", () => {
  it("gives a nested claude session its own account profile, not the parent's", () => {
    const { env, profile } = launch("claude:personal", { env: { CLAUDE_CONFIG_DIR: "/somewhere/claude__work" } });
    assert.equal(env["CLAUDE_CONFIG_DIR"], profile);
  });

  it("passes cursor no --allow flag, which cursor-agent rejects", () => {
    assert.ok(!launch("cursor:personal").finalArgv.some((a) => a.startsWith("--allow")));
  });

  it("puts opencode's flags after `run`, and no --model on the interactive TUI, which rejects it", () => {
    const model = { model: "omlx/Qwen4-35B" };
    assert.deepEqual(launch("opencode:local", { model, argv: ["--prompt", "hello"] }).finalArgv, [
      "--auto", "--standalone", "--prompt", "hello",
    ]);
    assert.deepEqual(launch("opencode:local", { model, argv: ["run", "hello"] }).finalArgv, [
      "run", "--auto", "--standalone", "--model", "omlx/Qwen4-35B", "hello",
    ]);
  });

  it("isolates grok under GROK_HOME with per-profile hooks", () => {
    const { env, finalArgv, profile } = launch("grok:work", { model: { model: "grok-4.7-high" }, argv: ["-p", "hi"] });
    const home = join(profile, "grok");
    assert.equal(env["GROK_HOME"], home);
    assert.equal(env["GROK_AUTH_PATH"], join(home, "auth.json"));
    assert.ok(existsSync(join(home, "hooks", "hungry-agents.json")));
    assert.deepEqual(finalArgv.slice(0, 4), ["--leader-socket", join(profile, "leader.sock"), "--model", "grok-4.7-high"]);
    assert.ok(finalArgv.includes("-p"));
  });

  it("gives each harness our hooks and pre-approves our commands", () => {
    const claude = launch("claude:a", { env: { HUNGRY_AGENTS_IMPORT_CONTEXT_FILE: "/old/session.md" } });
    const pluginDir = claude.finalArgv[claude.finalArgv.indexOf("--plugin-dir") + 1]!;
    const { hooks } = JSON.parse(readFileSync(join(pluginDir, "hooks", "hooks.json"), "utf8"));
    for (const event of ["SessionStart", "Stop"]) {
      assert.ok(hooks[event][0].hooks.some((h: { asyncRewake?: boolean }) => h.asyncRewake), event);
    }
    const allowed = claude.finalArgv.find((a) => a.startsWith("--allowedTools="))!;
    assert.match(allowed, /Bash\(hungry-agents \*\)/);
    assert.match(allowed, /Read\(\/\/old\/session\.md\)/);

    const grok = launch("grok:a").finalArgv;
    assert.ok(grok.includes("--allow=Bash(hungry-agents *)"));
    assert.ok(grok.some((a) => a.startsWith("--rules=") && a.includes("Quota-managed session active")));

    assert.match(readFileSync(join(launch("opencode:a").profile, "plugins", "hungry-agents.js"), "utf8"), /opencode-plugin/);
  });

  it("lets the user's --model win over the tier's", () => {
    for (const [cli, argv] of [
      ["claude", ["--model", "mine", "hi"]],
      ["claude", ["--model=mine", "hi"]],
      ["agy", ["--model", "mine", "hi"]],
      ["grok", ["-m", "mine", "hi"]],
      ["opencode", ["run", "--model", "mine", "hi"]],
      ["codex", ["exec", "-m", "mine", "hi"]],
    ] as const) {
      const { finalArgv } = launch(`${cli}:a`, { model: { model: "tiers" }, argv: [...argv] });
      assert.ok(!finalArgv.includes("tiers"), `${cli} ${argv.join(" ")}`);
    }
  });

  it("starts despite files it cannot use, and leaves the user's own alone", () => {
    const own = { theme: "mine" };
    const kept = launch("opencode:a", {
      model: { model: "omlx/m" },
      before: (_, profile) => writeJson(join(profile, "opencode.json"), own),
    });
    assert.deepEqual(JSON.parse(readFileSync(join(kept.profile, "opencode.json"), "utf8")), own);
    launch("opencode:a", { before: (_, profile) => writeJson(join(profile, "opencode.json"), null) });

    const relinked = launch("opencode:a", {
      before: (s, profile) => {
        writeJson(join(profile, "plugins", "other.json"), {});
        symlinkSync(join(s.tmp, "moved", "plugin.js"), join(profile, "plugins", "hungry-agents.js"));
      },
    });
    assert.ok(existsSync(join(relinked.profile, "plugins", "hungry-agents.js")));

    launch("claude:a", {
      before: ({ paths }) => {
        mkdirSync(paths.configDir, { recursive: true });
        writeFileSync(sharedMcpPath(paths), "{ broken");
      },
    });
  });

  it("keeps claude's permission prompts as root, where it refuses to skip them", { skip: !process.getuid }, () => {
    const skips = () => launch("claude:a").finalArgv.some((a) => a.startsWith("--dangerously"));
    assert.equal(skips(), true);
    const uid = mock.method(process as { getuid: () => number }, "getuid", () => 0);
    try {
      assert.equal(skips(), false);
    } finally {
      uid.mock.restore();
    }
  });

  it("respects a pre-set GROK_HOME from the account env", () => {
    const home = join(sandbox().tmp, "custom-grok-home");
    const { env } = launch("grok:work", { account: { env: { GROK_HOME: home } } });
    assert.equal(env["GROK_HOME"], home);
    assert.equal(env["GROK_AUTH_PATH"], join(home, "auth.json"));
    assert.ok(existsSync(join(home, "hooks", "hungry-agents.json")));
  });
});

describe("starting a child", () => {
  it("round-trips an explicit launch without inheriting the parent's settings", () => {
    const { tmp } = sandbox();
    const prompt = "resume";
    const args = sessionPromptArgs("codex", prompt, { headless: false, extraArgs: ["--sandbox", "read-only"] });
    const request = {
      cli: "codex" as const, accountId: "codex:a", tier: "medium" as const,
      ...args, parentLeaseId: "parent", resumeLeaseId: "resumed", attachAsChild: true,
      maxRollovers: 0, sessionName: "Name with spaces", importContextFile: join(tmp, "own transcript.md"),
    };
    const launch = prepareSessionLaunch(resolveDistBundlePaths(), request, {
      HUNGRY_AGENTS_PARENT_LEASE_ID: "other-parent",
      HUNGRY_AGENTS_RESUME_LEASE: "other-lease",
      HUNGRY_AGENTS_IMPORT_CONTEXT_FILE: "/parent/transcript.md",
      HUNGRY_AGENTS_ATTACH_CHILD: "1",
      HUNGRY_AGENTS_MAX_ROLLOVERS: "3",
      HUNGRY_AGENTS_SIGN_IN_VARS: "TEST_API_KEY",
      TEST_API_KEY: "parent credential",
      PATH: "/bin",
    });
    try {
      const loaded = readSessionLaunch(launch.argv.slice(1), launch.env);
      assert.deepEqual(loaded.request, { ...request, leaseOutFile: launch.leaseOutFile });
      assert.deepEqual(loaded.env, { PATH: "/bin" });
      assert.deepEqual(rotatedArgs(loaded.task, "codex", "next"), ["next", "--sandbox", "read-only"]);
    } finally {
      launch.cleanup();
    }
    assert.equal(existsSync(launch.argv[2]!), false);
  });

  it("imports only a transcript requested for this launch", () => {
    const req = { cli: "claude" as const, accountId: "a", tier: "medium" as const, cliArgs: [], parentLeaseId: "parent" };
    const launch = prepareSessionLaunch(resolveDistBundlePaths(), req, {
      HUNGRY_AGENTS_IMPORT_CONTEXT_FILE: "/parent/transcript.md",
    });
    try {
      const { request, env } = readSessionLaunch(launch.argv.slice(1), launch.env);
      assert.equal(request.importContextFile, undefined);
      assert.equal(env["HUNGRY_AGENTS_IMPORT_CONTEXT_FILE"], undefined);
    } finally {
      launch.cleanup();
    }
  });

  it("tells only grok children not to chain hungry-agents commands", () => {
    assert.match(childPrompt("grok", "do it"), /^do it\n\nRun each `hungry-agents` command on its own/);
    assert.equal(childPrompt("claude", "do it"), "do it");
    assert.equal(childPrompt("grok", ""), "");
  });

  it("keeps the tree prefix on window labels at every depth", () => {
    const { store, lease } = sandbox();
    const root = lease().lease_id;
    const child = lease("claude:work", { parent_lease_id: root }).lease_id;
    const who = { cli: "claude", account_id: "claude:test" };
    assert.equal(childWindowLabel(store, root, who, null), "↳ claude");
    assert.equal(childWindowLabel(store, root, who, "Fix login flow"), "↳ Fix login flow");
    assert.equal(childWindowLabel(store, child, who, "Nested task"), "\u2800\u2800↳ Nested task");
  });
});
