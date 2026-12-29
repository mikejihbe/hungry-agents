/** The Windows-only paths, run by naming the platform, so every machine checks them. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commandFor } from "../src/harness/find-binary.js";
import { supervisorSocketPath } from "../src/orchestration/supervisor.js";
import { replaceFile } from "../src/state/file-lock.js";
import { sandbox, tempDir } from "./helpers.js";

test("a .cmd script npm wrote is run as what it points at, with every argument whole", () => {
  const dir = tempDir();
  const shim = (name: string, ...lines: string[]) => {
    writeFileSync(join(dir, name), lines.join("\r\n"));
    return join(dir, name);
  };
  const args = ["-p", "two\nlines & \"quotes\""];
  const node = shim("a.cmd", '  SET "_prog=%dp0%\\node.exe"', '  SET "_prog=node"', 'title & "%_prog%"  "%dp0%\\cli.js" %*');
  assert.deepEqual(commandFor(node, args, "win32"), [process.execPath, [`${dir}\\cli.js`, ...args]]);
  const exe = shim("b.cmd", '"%~dp0\\bin\\tool.exe"   %*');
  assert.deepEqual(commandFor(exe, args, "win32"), [`${dir}\\bin\\tool.exe`, args]);
  assert.throws(() => commandFor(shim("c.cmd", "echo hand written"), args, "win32"), /Cannot tell what .* runs/);
  assert.deepEqual(commandFor(node, args, "linux"), [node, args]);
});

test("the supervisor listens on a pipe with a random name that both ends read", (t) => {
  const { paths } = sandbox();
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.after(() => Object.defineProperty(process, "platform", platform));
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  const pipe = supervisorSocketPath(paths, "root");
  assert.match(pipe, /^\\\\\.\\pipe\\hungry-agents-[0-9a-f-]{36}$/);
  assert.equal(supervisorSocketPath(paths, "root"), pipe);
  assert.notEqual(supervisorSocketPath(paths, "other"), pipe);
});

test("a file that cannot be replaced for another reason fails at once", () => {
  const dir = tempDir();
  assert.throws(() => replaceFile(join(dir, "missing"), join(dir, "target")), /ENOENT/);
});
