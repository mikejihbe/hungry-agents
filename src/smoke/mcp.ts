import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  agyManagedPath,
  loadSharedMcp,
  MCP_EXTRA_ENV,
  openCodeConfigContent,
  syncAgyMcp,
  syncGrokMcp,
  writeClaudeMcpConfig,
} from "../mcp/shared.js";
import type { HungryPaths } from "../paths.js";
import { resolveAgyMcpConfigPath } from "../shims/agy-hooks.js";
import { resolveDistBundlePaths } from "../shims/harness-artifacts.js";
import type { HarnessId } from "../types.js";
import type { SmokeCheck } from "./types.js";

const PROBE = "hungry-smoke";

/** Renders a server the way each harness is given it, into a throwaway folder. */
export function checkMcpRendering(harnesses: HarnessId[]): SmokeCheck[] {
  const dir = mkdtempSync(join(tmpdir(), "ha-smoke-mcp-"));
  const servers = { [PROBE]: { url: "https://example.invalid/mcp" } };
  const render: Partial<Record<HarnessId, () => string>> = {
    claude: () => readFileSync(writeClaudeMcpConfig(servers, dir)!, "utf8"),
    grok: () => (syncGrokMcp(servers, dir), readFileSync(join(dir, "config.toml"), "utf8")),
    agy: () => {
      syncAgyMcp(servers, join(dir, "mcp_config.json"), join(dir, "managed.json"));
      return readFileSync(join(dir, "mcp_config.json"), "utf8");
    },
    opencode: () => openCodeConfigContent(servers, undefined)!,
  };
  try {
    return harnesses.flatMap((harness): SmokeCheck[] => {
      const run = render[harness];
      if (!run) return [];
      const id = `${harness}:mcp:config`;
      try {
        const ok = run().includes(PROBE);
        return [{ id, harness, severity: ok ? "pass" : "fail", detail: ok ? "Shared MCP servers are written for this harness" : "The server is missing from the generated config" }];
      } catch (err) {
        return [{ id, harness, severity: "fail", detail: err instanceof Error ? err.message : String(err) }];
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
      return {
        id: `matrix:${harness}:${backend}:mcp_loaded`,
        harness,
        backend,
        severity: ok ? "pass" : "fail",
        detail: ok
          ? `${harness} started a shared MCP server and listed its tools`
          : `${harness} never listed the shared server's tools (${seen ? "it was started" : "it was never started"})`,
      };
    },
    stop(): void {
      if (previous === undefined) delete process.env[MCP_EXTRA_ENV];
      else process.env[MCP_EXTRA_ENV] = previous;
      // agy keeps one config per user, so take the probe back out of it.
      syncAgyMcp(loadSharedMcp(paths), resolveAgyMcpConfigPath(), agyManagedPath(paths));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
