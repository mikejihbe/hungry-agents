import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { waitForLeaseOutFile } from "../src/session/routed-launcher.js";

import { sandbox } from "./helpers.js";

test("a lease id file seen before it is filled is waited for", async () => {
  const file = join(sandbox().tmp, "lease");
  writeFileSync(file, "");
  setTimeout(() => writeFileSync(file, "lease-1"), 200);
  assert.equal(await waitForLeaseOutFile(file, 5_000), "lease-1");
});
