import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { permissionBypassFlag } from "../src/harness/permissions.js";
import { loadConfigFromTomlString } from "../src/config/schema.js";
import type { AccountSpec, HarnessId, PermissionMode } from "../src/types.js";

const flag = (cli: HarnessId, extra: Partial<AccountSpec> = {}, argv: string[] = [], defaultMode: PermissionMode = "bypass") =>
  permissionBypassFlag({ account: { cli, ...extra } as AccountSpec, defaultMode, argv });

describe("permissionBypassFlag", () => {
  it("names each harness's flag", () => {
    assert.equal(flag("claude"), "--dangerously-skip-permissions");
    assert.equal(flag("agy"), "--dangerously-skip-permissions");
    assert.equal(flag("grok"), "--always-approve");
    assert.equal(flag("opencode"), "--auto");
    assert.equal(flag("cursor"), "--force");
    assert.equal(flag("codex"), "--dangerously-bypass-approvals-and-sandbox");
  });

  it("lets the account override the default in both directions", () => {
    assert.equal(flag("claude", { permission_mode: "prompt" }), null);
    assert.equal(flag("claude", { permission_mode: "bypass" }, [], "prompt"), "--dangerously-skip-permissions");
    assert.equal(flag("claude", {}, [], "prompt"), null);
  });

  it("yields to a permission flag the caller passed", () => {
    assert.equal(flag("claude", {}, ["--permission-mode=plan"]), null);
    assert.equal(flag("cursor", {}, ["-f"]), null);
    assert.equal(flag("codex", {}, ["-s", "read-only"]), null);
    assert.equal(flag("opencode", {}, ["run", "-f", "a.txt"]), "--auto");
  });

  it("defaults to bypass and rejects other values", () => {
    assert.equal(loadConfigFromTomlString("version = 1").defaults.permission_mode, "bypass");
    assert.throws(() => loadConfigFromTomlString('version = 1\n[defaults]\npermission_mode = "off"'), /must be one of bypass, prompt/);
  });
});
