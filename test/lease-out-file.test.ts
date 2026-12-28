import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { newLeaseOutFilePath, waitForLeaseOutFile } from "../src/session/routed-launcher.js";

test("a lease id file seen before it is filled is waited for", async () => {
  const file = newLeaseOutFilePath();
  writeFileSync(file, "");
  setTimeout(() => writeFileSync(file, "lease-1"), 200);
  assert.equal(await waitForLeaseOutFile(file, 5_000), "lease-1");
});
