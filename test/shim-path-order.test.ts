import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runDoctor } from "../src/cli/doctor.js";
import { removeFencedBlock, runInstall, runUninstall, upsertFencedBlock } from "../src/cli/installer.js";
import { sandbox, tempDir, withEnv } from "./helpers.js";

/** A home whose startup files put their own `claude` in front, as installers tell people to. */
function setup() {
  const { paths } = sandbox();
  const home = tempDir();
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  for (const rc of [".zprofile", ".zshrc", ".bashrc", ".bash_profile"]) {
    writeFileSync(join(home, rc), `export PATH="${bin}:$PATH"\n`);
  }
  return { home, bin, paths };
}

const resolve = (shell: string, flags: string, home: string): string =>
  execFileSync(shell, [flags, "command -v claude; echo \"$PATH\""], {
    env: { HOME: home, PATH: `${join(home, ".local", "bin")}:/usr/bin:/bin` },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

for (const [shell, modes] of [["/bin/zsh", ["-c", "-lc", "-ic", "-lic"]], ["/bin/bash", ["-lc", "-ic"]]] as const) {
  test(`${shell} finds the shim first although startup files prepend`, { skip: !existsSync(shell) }, () => {
    const s = setup();
    runInstall(s.paths, { homeDir: s.home, platform: "darwin" });
    for (const flags of modes) {
      const [found, path] = resolve(shell, flags, s.home).split("\n");
      assert.equal(found, join(s.paths.shimsDir, "claude"), `${shell} ${flags}`);
      assert.equal(path!.split(":").filter((d) => d === s.paths.shimsDir).length, 1, `${shell} ${flags}: ${path}`);
    }
  });
}

test("reinstall moves the block to the end; uninstall leaves the other lines apart", () => {
  const s = setup();
  const rc = join(s.home, ".zshrc");
  runInstall(s.paths, { homeDir: s.home, platform: "darwin" });
  writeFileSync(rc, `${readFileSync(rc, "utf8")}export LATER=1\n`);
  runInstall(s.paths, { homeDir: s.home, platform: "darwin" });
  const content = readFileSync(rc, "utf8");
  assert.ok(content.trimEnd().endsWith("# <<< hungry-agents initialize <<<"), content);
  assert.equal(content.match(/>>> hungry-agents/g)!.length, 1);
  assert.equal(upsertFencedBlock(content, ["x"]).match(/>>> hungry-agents/g)!.length, 1);
  assert.equal(removeFencedBlock(`a\n\n${upsertFencedBlock("", ["x"])}b\n`), "a\nb\n");
  runUninstall(s.paths, { homeDir: s.home });
  for (const name of [".zshrc", ".zprofile", ".bash_profile"]) {
    assert.doesNotMatch(readFileSync(join(s.home, name), "utf8"), /hungry-agents/, name);
  }
  assert.ok(!existsSync(join(s.home, ".profile")), "a file bash would newly read was created");
});

test("doctor warns when a command skips its shim", async () => {
  const s = setup();
  runInstall(s.paths, { homeDir: s.home, platform: "darwin", modifyPath: false });
  const check = (PATH: string) =>
    withEnv({ PATH }, () => runDoctor(s.paths).checks.find((c) => c.name === "shims_on_path")!);
  const behind = await check(`${s.bin}:${s.paths.shimsDir}`);
  assert.equal(behind.status, "warn");
  assert.match(behind.detail, /claude \(.*\.local\/bin\/claude\)/);
  assert.equal((await check(`${s.paths.shimsDir}:${s.bin}`)).status, "pass");
});
