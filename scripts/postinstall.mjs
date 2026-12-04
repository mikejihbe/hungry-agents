import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const isGlobalInstall = process.env.npm_config_global === "true";
const isCi = Boolean(process.env.CI);
const skip = Boolean(process.env.HUNGRY_AGENTS_SKIP_POSTINSTALL);

if (isGlobalInstall && !isCi && !skip) {
  const here = dirname(fileURLToPath(import.meta.url));
  const cliMjs = resolve(join(here, "..", "dist", "cli.mjs"));
  if (existsSync(cliMjs)) {
    try {
      spawnSync(process.execPath, [cliMjs, "install"], { stdio: "inherit" });
    } catch {
      // Never fail package installation if shell profile setup is restricted
    }
  }
}
