import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfigFromTomlString } from "../src/config/schema.js";
import { prepareSessionLaunchConfig } from "../src/launch/profile-setup.js";
import type { FolderTrustMode, HarnessId } from "../src/types.js";
import { sandbox } from "./helpers.js";

function launch(cli: HarnessId, mode?: FolderTrustMode, argv: string[] = [], inherited: NodeJS.ProcessEnv = {}) {
  const s = sandbox();
  const account = s.account(`${cli}:a`, mode ? { folder_trust: mode } : {});
  return prepareSessionLaunchConfig({
    account,
    modelSpec: account.models.medium!,
    lease: s.lease(account.id),
    handoffFilePath: join(s.tmp, "h.md"),
    userArgv: argv,
    paths: s.paths,
    baseEnv: { HOME: s.tmp, ...inherited },
  });
}

const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]!;
const trustedByCodex = (env: NodeJS.ProcessEnv) =>
  readFileSync(join(env["CODEX_HOME"]!, "hungry-agents.config.toml"), "utf8").includes('trust_level = "trusted"');

/** What tells each harness to open the folder without asking. opencode never asks. */
const TRUSTS: Record<Exclude<HarnessId, "opencode">, (made: ReturnType<typeof launch>) => boolean> = {
  claude: ({ env }) => env["CLAUDE_CODE_SANDBOXED"] === "1",
  grok: ({ finalArgv }) => finalArgv.includes("--trust"),
  cursor: ({ finalArgv }) => finalArgv.includes("--trust"),
  codex: ({ env }) => trustedByCodex(env),
  agy: ({ finalArgv }) => JSON.parse(after(finalArgv, "--settings")).trustedWorkspaces?.includes(process.cwd()) ?? false,
};

describe("folder trust", () => {
  it("defaults to trust and rejects other values", () => {
    assert.equal(loadConfigFromTomlString("version = 1").defaults.folder_trust, "trust");
    assert.throws(() => loadConfigFromTomlString('version = 1\n[defaults]\nfolder_trust = "off"'), /must be one of trust, prompt/);
  });

  for (const [cli, trusted] of Object.entries(TRUSTS) as [keyof typeof TRUSTS, (typeof TRUSTS)["claude"]][]) {
    it(`opens ${cli} without its dialog unless the account says prompt`, () => {
      assert.equal(trusted(launch(cli)), true);
      assert.equal(trusted(launch(cli, "prompt")), false);
    });
  }

  it("does not hand a parent session's trust to an account that asks", () => {
    const parent = launch("claude").env;
    assert.equal(launch("claude", "prompt", [], parent).env["CLAUDE_CODE_SANDBOXED"], undefined);
  });

  it("leaves a variable the user set themselves", () => {
    const own = { CLAUDE_CODE_SANDBOXED: "1" };
    assert.equal(launch("claude", "prompt", [], own).env["CLAUDE_CODE_SANDBOXED"], "1");
  });

  it("does not repeat a trust flag the caller passed", () => {
    for (const cli of ["grok", "cursor"] as const) {
      assert.equal(launch(cli, "trust", ["--trust"]).finalArgv.filter((a) => a === "--trust").length, 1);
    }
  });
});
