/**
 * Two accounts of one harness never share a sign-in, even when one starts work
 * for the other from inside its own session. Add a row for any new place that
 * runs a harness for an account.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { claudeLaunchModel } from "../src/collectors/claude-model-access.js";
import { probeSingleAccount } from "../src/collectors/index.js";
import { listModels } from "../src/collectors/models.js";
import { SHELL_KEY_VARS, SIGN_IN_VARS } from "../src/harness/account-home.js";
import { ensureHarnessPluginArtifacts } from "../src/launch/harness-footprint.js";
import { prepareSessionLaunchConfig } from "../src/launch/profile-setup.js";
import { locateProviderSession } from "../src/session/cross-provider-resume.js";
import { runDoctor } from "../src/smoke/doctor.js";
import type { AccountSpec } from "../src/types.js";
import { type Sandbox, sandbox, withEnv, writeJson } from "./helpers.js";

const SESSION = "0e0e0e0e-1111-4222-8333-444444444444";
const SIGN_IN = ["GROK_HOME", "GROK_AUTH_PATH", "XAI_API_KEY", "GROK_OAUTH_TOKEN"] as const;

/** A `grok` that notes the sign-in it was started with. */
const fakeGrok = (s: Sandbox) => {
  const log = join(s.tmp, "grok-env");
  s.fakeCli("grok", `#!/bin/sh\nfor v in ${SIGN_IN.join(" ")}; do eval "echo $v=\\$$v"; done >> "${log}"\necho grok-4.7\n`);
  return () => readFileSync(log, "utf8");
};

const launchEnv = (s: Sandbox, account: AccountSpec, baseEnv: NodeJS.ProcessEnv) => {
  ensureHarnessPluginArtifacts(s.paths);
  return prepareSessionLaunchConfig({
    account,
    modelSpec: account.models.medium!,
    lease: s.lease(account.id),
    handoffFilePath: join(s.tmp, "handoff.md"),
    userArgv: [],
    paths: s.paths,
    baseEnv,
  }).env;
};

/** Account `b`, seen from a session that is running on account `a`. */
function fromInsideAnother() {
  const s = sandbox();
  const a = s.account("grok:a", { env: { XAI_API_KEY: "key-a", GROK_OAUTH_TOKEN: "token-a" } });
  const b = s.account("grok:b");
  const session = launchEnv(s, a, { HOME: s.tmp, PATH: s.env["PATH"] });
  const inside = Object.fromEntries(Object.entries(session).filter((e): e is [string, string] => e[1] !== undefined));
  const home = join(b.profile_dir, "grok");
  const own = `GROK_HOME=${home}\nGROK_AUTH_PATH=${join(home, "auth.json")}\nXAI_API_KEY=\nGROK_OAUTH_TOKEN=\n`;
  return { s, b, inside, home, own, seen: fakeGrok(s) };
}

const RUNS_GROK: [string, (t: ReturnType<typeof fromInsideAnother>) => unknown][] = [
  ["a session", ({ s, b, inside }) => {
    const env = launchEnv(s, b, inside);
    s.fakeCli("show", "");
    return SIGN_IN.map((v) => `${v}=${env[v] ?? ""}\n`).join("");
  }],
  ["a model list", async ({ b, seen }) => (await listModels(b), seen())],
  ["a transcript export", ({ s, seen }) => {
    // Otherwise a is asked first, rightly as itself.
    s.config.accounts[0]!.enabled = false;
    locateProviderSession(s.config, s.paths, SESSION, { cli: "grok" });
    return seen();
  }],
  ["a sign-in", ({ s, seen }) => {
    s.save();
    const res = s.cli("login", "grok:b", "--no-install");
    assert.equal(res.status, 0, res.stderr);
    return seen();
  }],
  ["a quota probe", async ({ b, home, seen }) => {
    writeJson(join(home, "auth.json"), {});
    b.collector_options.timeout_ms = 5_000;
    await probeSingleAccount(b);
    return seen();
  }],
];

describe("separate grok accounts", () => {
  for (const [what, run] of RUNS_GROK) {
    it(`${what} for one signs in as itself`, async () => {
      const t = fromInsideAnother();
      const got = await withEnv(t.inside, () => run(t));
      assert.equal(String(got).replace(/grok-4\.7\n/g, ""), t.own);
    });
  }
});

test("doctor warns about a key in the shell that would reach an account without its own", async () => {
  const s = sandbox();
  s.account("grok:a");
  s.account("grok:b", { env: { XAI_API_KEY: "key-b" } });
  s.account("claude:off", { enabled: false });
  s.save();
  const warned = (env: Record<string, string>) =>
    withEnv(env, () => runDoctor(s.paths).checks.filter((c) => c.name === "shell_keys" && c.status === "warn"));
  const clear = Object.fromEntries(Object.values(SHELL_KEY_VARS).flat().map((name) => [name, ""]));

  const [warning, ...rest] = await warned({ ...clear, XAI_API_KEY: "secret", ANTHROPIC_API_KEY: "secret" });
  assert.match(warning!.detail, /^XAI_API_KEY is set in this shell and reaches grok:a,/);
  assert.doesNotMatch(warning!.detail, /secret/);
  assert.deepEqual(rest, []);
  // A key this session took from its own account is not the user's.
  assert.deepEqual(await warned({ ...clear, XAI_API_KEY: "key-b", [SIGN_IN_VARS]: "XAI_API_KEY" }), []);
});

test("a Claude model access check signs into the target account", async () => {
  const s = sandbox();
  const a = s.account("claude:a", { env: { ANTHROPIC_API_KEY: "key-a", CLAUDE_CODE_OAUTH_TOKEN: "token-a" } });
  const b = s.account("claude:b", { env: { CLAUDE_CONFIG_DIR: join(s.tmp, "profile b"), ANTHROPIC_AUTH_TOKEN: "token-b" } });
  const inside = launchEnv(s, a, s.env);
  const log = join(s.tmp, "claude-env.json");
  const binary = s.fakeCli("claude", `#!${process.execPath}
const { CLAUDE_CONFIG_DIR, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, HUNGRY_AGENTS_LEASE_ID } = process.env;
require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  CLAUDE_CONFIG_DIR, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, HUNGRY_AGENTS_LEASE_ID,
}));
console.log(JSON.stringify({ type: "result", is_error: false }));
`);
  const vars = Object.fromEntries(Object.entries(inside).filter((e): e is [string, string] => e[1] !== undefined));
  await withEnv(vars, () =>
    claudeLaunchModel({ account: b, tier: "max", modelSpec: b.models.max!, binary, userArgv: [] }, s.paths),
  );
  assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), {
    CLAUDE_CONFIG_DIR: b.env["CLAUDE_CONFIG_DIR"],
    ANTHROPIC_AUTH_TOKEN: "token-b",
  });
});
