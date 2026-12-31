import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchMcp, MCP_EXTRA_ENV } from "../mcp/registry.js";
import {
  grokMcpFiles,
  openCodeConfigContent,
  syncAgyMcp,
  syncGrokMcp,
  writeClaudeMcpConfig,
} from "../mcp/shared.js";
import type { HungryPaths } from "../paths.js";
import { HARNESS_FOOTPRINT } from "../launch/harness-footprint.js";
import { resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import type { HarnessId } from "../types.js";
import { checksAbout, errorText, type SmokeCheck } from "./types.js";
import { writeCodexProfile } from "../launch/codex.js";

const PROBE = "hungry-smoke";

/** Renders a server the way each harness is given it, into a throwaway folder. */
export function checkMcpRendering(harnesses: HarnessId[]): SmokeCheck[] {
  const dir = mkdtempSync(join(tmpdir(), "ha-smoke-mcp-"));
  const servers = { [PROBE]: { url: "https://example.invalid/mcp" } };
  const render: Partial<Record<HarnessId, () => string>> = {
    claude: () => readFileSync(writeClaudeMcpConfig(servers, join(dir, "claude-mcp.json"))!, "utf8"),
    grok: () => (syncGrokMcp(servers, dir), readFileSync(grokMcpFiles(dir).config, "utf8")),
    agy: () => {
      syncAgyMcp(servers, join(dir, "mcp_config.json"), join(dir, "managed.json"));
      return readFileSync(join(dir, "mcp_config.json"), "utf8");
    },
    opencode: () => openCodeConfigContent(servers, undefined)!,
    codex: () => readFileSync(writeCodexProfile({ file: join(dir, "codex-profile.toml"), dataDir: dir, sharedMcp: servers, envNames: [] }), "utf8"),
  };
  try {
    return harnesses.flatMap((harness): SmokeCheck[] => {
      const run = render[harness];
      if (!run) return [];
      const check = checksAbout(`${harness}:mcp`, { harness });
      try {
        return run().includes(PROBE)
          ? [check("config", "pass", "Shared MCP servers are written for this harness")]
          : [check("config", "fail", "The server is missing from the generated config")];
      } catch (err) {
        return [check("config", "fail", errorText(err))];
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Gives the next spawned child a probe server; `check` says whether its harness used it. */
export function startMcpProbe(paths: HungryPaths) {
  const dir = mkdtempSync(join(tmpdir(), "ha-smoke-probe-"));
  const logFile = join(dir, "probe.log");
  const extra = join(dir, "mcp.json");
  const probe = join(resolveDistBundlePaths().mcpMjs, "..", "mcp-probe.mjs");
  writeFileSync(extra, JSON.stringify({ mcpServers: { [PROBE]: { command: process.execPath, args: [probe, logFile] } } }));
  const previous = process.env[MCP_EXTRA_ENV];
  process.env[MCP_EXTRA_ENV] = extra;

  return {
    async check(harness: HarnessId, backend: string, timeoutMs = 20_000): Promise<SmokeCheck> {
      const deadline = Date.now() + timeoutMs;
      let seen = "";
      for (;;) {
        try {
          seen = readFileSync(logFile, "utf8");
        } catch {
          seen = "";
        }
        if (seen.includes("tools/list") || Date.now() >= deadline) break;
        await delay(500);
      }
      const ok = seen.includes("tools/list");
      return checksAbout(`matrix:${harness}:${backend}`, { harness, backend })(
        "mcp_loaded",
        ok,
        ok
          ? `${harness} started a shared MCP server and listed its tools`
          : `${harness} never listed the shared server's tools (${seen ? "it was started" : "it was never started"})`,
      );
    },
    stop(): void {
      if (previous === undefined) delete process.env[MCP_EXTRA_ENV];
      else process.env[MCP_EXTRA_ENV] = previous;
      // agy keeps one config per user, so take the probe back out of it.
      const { mcp, managed } = HARNESS_FOOTPRINT.agy.user(paths, process.env);
      syncAgyMcp(launchMcp(paths, {}), mcp.path, managed.path);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
