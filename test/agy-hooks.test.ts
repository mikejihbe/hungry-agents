import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  HUNGRY_AGY_HOOK_SET_ID,
  ensureAgyProfileIntegration,
  resolveAgyHooksJsonPath,
  resolveAgyMcpConfigPath,
} from "../src/shims/agy-hooks.js";

test("ensureAgyProfileHooks merges into gemini config hooks.json", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-agy-hooks-"));
  const configDir = join(tmp, "gemini", "config");
  const env = { GEMINI_CONFIG_DIR: configDir };
  assert.equal(resolveAgyHooksJsonPath(env), join(configDir, "hooks.json"));

  const { hooksFile, mcpFile } = ensureAgyProfileIntegration(env);
  const parsed = JSON.parse(readFileSync(hooksFile, "utf8")) as Record<
    string,
    { PreToolUse?: unknown[]; enabled?: boolean }
  >;
  assert.equal(parsed[HUNGRY_AGY_HOOK_SET_ID]?.enabled, true);
  assert.ok(parsed[HUNGRY_AGY_HOOK_SET_ID]?.PreToolUse);
  assert.equal(resolveAgyMcpConfigPath(env), mcpFile);
  const mcp = JSON.parse(readFileSync(mcpFile, "utf8")) as Record<
    string,
    { command?: string }
  >;
  assert.ok(mcp["hungry-agents"]?.command);
});