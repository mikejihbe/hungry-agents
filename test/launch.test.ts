/** The command line and environment each harness starts with. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildInteractiveArgs } from "../src/harness/argv.js";
import { childPrompt, childWindowLabel } from "../src/orchestration/spawn.js";
import { buildShimLaunchEnv } from "../src/session/routed-launcher.js";
import { prepareSessionLaunchConfig } from "../src/shims/profile-setup.js";
import type { AccountSpec, ModelTierSpec } from "../src/types.js";
import { sandbox } from "./helpers.js";

function launch(
  accountId: string,
  more: { account?: Partial<AccountSpec>; model?: Partial<ModelTierSpec>; argv?: string[]; env?: NodeJS.ProcessEnv } = {},
) {
  const s = sandbox();
  const account = s.account(accountId, more.account);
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
    ] as const) {
      assert.deepEqual(buildInteractiveArgs(cli, "hi"), args);
      assert.deepEqual(buildInteractiveArgs(cli, ""), []);
    }
  });
});

describe("prepareSessionLaunchConfig", () => {
  it("gives a nested claude session its own account profile, not the parent's", () => {
    const { env, profile } = launch("claude:personal", { env: { CLAUDE_CONFIG_DIR: "/somewhere/claude__work" } });
    assert.equal(env.CLAUDE_CONFIG_DIR, profile);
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
    assert.equal(env.GROK_HOME, home);
    assert.equal(env.GROK_AUTH_PATH, join(home, "auth.json"));
    assert.ok(existsSync(join(home, "hooks", "hungry-agents.json")));
    assert.deepEqual(finalArgv.slice(0, 4), ["--leader-socket", join(profile, "leader.sock"), "--model", "grok-4.7-high"]);
    assert.ok(finalArgv.includes("-p"));
  });

  it("respects a pre-set GROK_HOME from the account env", () => {
    const home = join(sandbox().tmp, "custom-grok-home");
    const { env } = launch("grok:work", { account: { env: { GROK_HOME: home } } });
    assert.equal(env.GROK_HOME, home);
    assert.equal(env.GROK_AUTH_PATH, join(home, "auth.json"));
    assert.ok(existsSync(join(home, "hooks", "hungry-agents.json")));
  });
});

describe("starting a child", () => {
  it("names the parent and starts outside any shim", () => {
    const env = buildShimLaunchEnv({ cli: "claude", accountId: "a", tier: "medium", cliArgs: [], parentLeaseId: "parent" });
    assert.equal(env.HUNGRY_AGENTS_PARENT_LEASE_ID, "parent");
    assert.equal(env.HUNGRY_AGENTS_RESUME_LEASE, undefined);
    assert.equal(env.HUNGRY_AGENTS_SHIM_DEPTH, "0");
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
    assert.equal(childWindowLabel(store, root, 1, who), "↳ #1 claude (claude:test)");
    assert.equal(childWindowLabel(store, root, 2, who, "eng-1"), "↳ #2 eng-1");
    assert.equal(childWindowLabel(store, child, 3, who, "eng-2"), "\u2800\u2800↳ #3 eng-2");
  });
});
