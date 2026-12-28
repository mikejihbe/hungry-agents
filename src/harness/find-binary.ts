import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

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

/** The first executable of that name on PATH; null when there is none. */
export function findBinary(
  binaryName: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const searchDirs = (env["PATH"] ?? "").split(delimiter).filter(Boolean);

  const extensions =
    platform === "win32"
      ? (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD")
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
