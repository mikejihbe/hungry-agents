import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { normalizePathForComparison } from "../paths.js";

function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform,
): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function buildPathWithoutShims(
  shimsDir: string,
  envPath: string = process.env.PATH ?? "",
  platform: NodeJS.Platform = process.platform,
): string {
  const targetNorm = normalizePathForComparison(shimsDir, platform);
  const parts = envPath.split(delimiter).filter(Boolean);
  const filtered = parts.filter(
    (dir) => normalizePathForComparison(dir, platform) !== targetNorm,
  );
  return filtered.join(delimiter);
}

/**
 * Harness ids whose upstream binary differs from the harness name: the
 * `cursor` on PATH is the IDE launcher; the agent CLI is `cursor-agent`.
 */
const UPSTREAM_BINARY_OVERRIDES: Record<string, string> = {
  cursor: "cursor-agent",
};

export function upstreamBinaryName(cli: string): string {
  return UPSTREAM_BINARY_OVERRIDES[cli] ?? cli;
}

/**
 * Resolves the real upstream CLI executable on PATH while strictly skipping
 * hungry-agents' own shims directory so recursive shim loops cannot happen.
 */
export function resolveUpstreamBinary(
  binaryName: string,
  shimsDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const cleanPath = buildPathWithoutShims(shimsDir, env.PATH ?? "", platform);
  const searchDirs = cleanPath.split(delimiter).filter(Boolean);

  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean)
      : [""];

  for (const dir of searchDirs) {
    if (platform === "win32" && /\.[a-zA-Z0-9]+$/.test(binaryName)) {
      const candidate = join(dir, binaryName);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
    for (const ext of extensions) {
      const candidate = join(dir, binaryName + ext);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}
