import * as esbuild from "esbuild";
import { chmodSync, readdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
rmSync("dist-test", { recursive: true, force: true });

const forCoverage = Boolean(process.env.NODE_V8_COVERAGE);
const shared = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outExtension: { ".js": ".mjs" },
  external: ["node:*", "node-pty"],
  logLevel: "warning",
  // A coverage run finds its way back to src, and counts code that no program uses. We ship neither.
  sourcemap: forCoverage,
  sourcesContent: false,
  treeShaking: !forCoverage,
};

const programs = {
  cli: "src/cli/main.ts",
  session: "src/launch/session-entry.ts",
  hook: "src/hooks/hook-entry.ts",
  mcp: "src/mcp/mcp-entry.ts",
  "mcp-probe": "src/smoke/mcp-probe.ts",
  "mcp-proxy": "src/mcp/proxy-entry.ts",
  "rex-launch": "src/orchestration/terminal-backends/rex-launch.ts",
  "rex-context-pane": "src/orchestration/terminal-backends/rex-context-pane.ts",
};
const tests = readdirSync("test", { recursive: true }).filter((file) => file.endsWith(".test.ts"));

await Promise.all([
  esbuild.build({
    ...shared,
    entryPoints: programs,
    outdir: "dist",
    banner: { js: "#!/usr/bin/env node" },
  }),
  esbuild.build({
    ...shared,
    entryPoints: { "opencode-plugin": "src/hooks/opencode-plugin.ts" },
    outdir: "dist",
  }),
  esbuild.build({
    ...shared,
    entryPoints: tests.map((file) => `test/${file}`),
    outbase: "test",
    outdir: "dist-test",
  }),
]);
for (const name of Object.keys(programs)) chmodSync(`dist/${name}.mjs`, 0o755);
