import assert from "node:assert/strict";
import { lstatSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { writeFileAtomic } from "../src/files.js";
import { tempDir } from "./helpers.js";

const posix = { skip: process.platform === "win32" };

describe("writeFileAtomic", () => {
  it("writes through a symlink and leaves the link and no temporary file", posix, () => {
    const dir = tempDir();
    writeFileSync(join(dir, "kept"), "old");
    symlinkSync(join(dir, "kept"), join(dir, "link"));
    writeFileAtomic(join(dir, "link"), "new", { mode: 0o600 });
    assert.ok(lstatSync(join(dir, "link")).isSymbolicLink());
    assert.equal(readFileSync(join(dir, "kept"), "utf8"), "new");
    assert.equal(statSync(join(dir, "kept")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).sort(), ["kept", "link"]);
  });

  it("creates missing folders", () => {
    const file = join(tempDir(), "a", "b");
    writeFileAtomic(file, "x");
    assert.equal(readFileSync(file, "utf8"), "x");
  });
});
