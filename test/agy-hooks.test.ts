import { HARNESS_FOOTPRINT } from "../src/launch/harness-footprint.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PREAPPROVED_TOOLS } from "../src/mcp/preapproved.js";
import {
  buildAgySessionSettings,
  ensureAgyProfileIntegration,
  HUNGRY_AGY_HOOK_SET_ID,
} from "../src/launch/agy-hooks.js";
import { sandbox, tempDir, writeJson } from "./helpers.js";

test("ensureAgyProfileHooks merges into gemini config hooks.json and mcp_config.json", () => {
  const { paths, tmp } = sandbox();
  const file = writeJson(join(tmp, ".gemini", "config", "hooks.json"), { "other-tool": { enabled: true } });
  // agy ignores GEMINI_CONFIG_DIR, so we must too.
  const env = { HOME: tmp, GEMINI_CONFIG_DIR: join(tmp, "elsewhere") };
  ensureAgyProfileIntegration(env, HARNESS_FOOTPRINT.agy.user(paths, env));
  const hooks = JSON.parse(readFileSync(file, "utf8"));
  const ours = hooks[HUNGRY_AGY_HOOK_SET_ID];
  assert.equal(ours.enabled, true);
  assert.ok(ours.PreToolUse && ours.PreInvocation);
  assert.ok(hooks["other-tool"]);
  const mcpFile = join(tmp, ".gemini", "config", "mcp_config.json");
  assert.ok(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers["hungry-agents"].command);
});

test("agy session settings add our rules and keep the user's", () => {
  const tmp = tempDir();
  const file = writeJson(join(tmp, ".gemini", "antigravity-cli", "settings.json"), {
    permissions: { allow: ["command(git)"], deny: ["command(sudo)"] },
  });
  const original = readFileSync(file, "utf8");

  assert.deepEqual(JSON.parse(buildAgySessionSettings({ HOME: tmp })), {
    permissions: {
      allow: ["command(git)", ...PREAPPROVED_TOOLS.map((t) => `mcp(hungry-agents/${t})`), "command(hungry-agents)"],
      deny: ["command(sudo)"],
    },
  });
  assert.equal(readFileSync(file, "utf8"), original);
});
