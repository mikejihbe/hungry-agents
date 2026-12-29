import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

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

/**
 * What to spawn to run `binary` with `args`. npm installs a CLI on Windows as a
 * `.cmd` script, which Node will not start itself, and cmd.exe would cut a prompt
 * at its first newline. So run what the script points at.
 */
export function commandFor(binary: string, args: string[], platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(binary)) return [binary, args];
  const script = readFileSync(binary, "utf8");
  const inScriptDir = (token: string) => token.replace(/%(~dp0|dp0%)\\?/i, `${dirname(binary)}\\`);
  const run = script.split(/\r?\n/).findLast((line) => line.includes("%*"));
  const tokens = [...(run ?? "").matchAll(/"([^"]*)"/g)].map((match) => match[1]!);
  if (!tokens.length) throw new Error(`Cannot tell what ${binary} runs. Install the CLI with npm or its own installer.`);
  // `%_prog%` is the interpreter the script chose above: one beside it, else one on the PATH.
  const named = [...script.matchAll(/SET "_prog=([^"%]+)"/g)].at(-1)?.[1] ?? "node";
  const beside = join(dirname(binary), `${named}.exe`);
  const program = existsSync(beside) ? beside : named === "node" ? process.execPath : named;
  const [file, ...rest] = tokens.map((token) => (token === "%_prog%" ? program : inScriptDir(token)));
  return [file!, [...rest, ...args]];
}
