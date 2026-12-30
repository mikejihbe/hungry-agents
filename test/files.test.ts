import assert from "node:assert/strict";
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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

  it("creates the file a symlink points to", posix, () => {
    const dir = tempDir();
    symlinkSync("kept", join(dir, "link"));
    writeFileAtomic(join(dir, "link"), "new");
    assert.ok(lstatSync(join(dir, "link")).isSymbolicLink());
    assert.equal(readFileSync(join(dir, "kept"), "utf8"), "new");
  });

  it("changes a hard-linked file under each of its names", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "one"), "old and longer");
    linkSync(join(dir, "one"), join(dir, "two"));
    writeFileAtomic(join(dir, "one"), "new");
    assert.equal(readFileSync(join(dir, "two"), "utf8"), "new");
    assert.deepEqual(readdirSync(dir), ["one", "two"]);
  });

  it("writes a file whose folder takes no new ones", posix, () => {
    const dir = tempDir();
    writeFileSync(join(dir, "file"), "old");
    chmodSync(dir, 0o555);
    try {
      writeFileAtomic(join(dir, "file"), "new");
      assert.throws(() => writeFileAtomic(join(dir, "other"), "x"), { code: "EACCES" });
    } finally {
      chmodSync(dir, 0o755);
    }
    assert.equal(readFileSync(join(dir, "file"), "utf8"), "new");
  });

  it("leaves no temporary file when the write cannot land", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "folder"));
    assert.throws(() => writeFileAtomic(join(dir, "folder"), "x"));
    assert.deepEqual(readdirSync(dir), ["folder"]);
  });

  it("creates missing folders", () => {
    const file = join(tempDir(), "a", "b");
    writeFileAtomic(file, "x");
    assert.equal(readFileSync(file, "utf8"), "x");
  });
});
