import * as esbuild from "esbuild";
import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

rmSync("dist", { recursive: true, force: true });
rmSync("dist-test", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });

const shared = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  external: ["node:*", "node-pty"],
  logLevel: "warning",
};

const cliEntrypoints = [
  { in: "src/cli/main.ts", out: "dist/cli.mjs", shebang: true },
  { in: "src/shims/shim-entry.ts", out: "dist/shim.mjs", shebang: true },
  { in: "src/hooks/hook-entry.ts", out: "dist/hook.mjs", shebang: true },
  { in: "src/mcp/mcp-entry.ts", out: "dist/mcp.mjs", shebang: true },
  { in: "src/smoke/mcp-probe.ts", out: "dist/mcp-probe.mjs", shebang: true },
  { in: "src/mcp/proxy-entry.ts", out: "dist/mcp-proxy.mjs", shebang: true },
  { in: "src/orchestration/terminal-backends/rex-launch.ts", out: "dist/rex-launch.mjs", shebang: true },
  { in: "src/hooks/opencode-plugin.ts", out: "dist/opencode-plugin.mjs", shebang: false },
  {
    in: "src/smoke/live-matrix-cli.ts",
    out: "dist/smoke-live-matrix.mjs",
    shebang: true,
  },
];

for (const entry of cliEntrypoints) {
  await esbuild.build({
    ...shared,
    entryPoints: [entry.in],
    outfile: entry.out,
    banner: entry.shebang ? { js: "#!/usr/bin/env node" } : undefined,
  });
  if (entry.shebang) {
    chmodSync(entry.out, 0o755);
  }
}

function findTests(dir) {
  const results = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, item.name);
    if (item.isDirectory()) {
      results.push(...findTests(full));
    } else if (item.name.endsWith(".test.ts")) {
      results.push(full);
    }
  }
  return results;
}

const testFiles = findTests("test");
if (testFiles.length > 0) {
  for (const tf of testFiles) {
    const out = tf.replace(/^test\//, "dist-test/").replace(/\.ts$/, ".mjs");
    await esbuild.build({
      ...shared,
      entryPoints: [tf],
      outfile: out,
    });
  }
}
