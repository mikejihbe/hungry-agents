import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { watchForChildMail } from "../src/hooks/mail-watch.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { mail, sandbox } from "./helpers.js";

test("a report that lands while the watcher is looking still reaches the parent", async () => {
  const s = sandbox();
  const parent = s.lease().lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent }).lease_id;
  withAgentsStore(s.paths, (agents) =>
    agents.upsertSpawn({
      spawn_id: "s1",
      root_lease_id: parent,
      parent_lease_id: parent,
      child_lease_id: child,
      spawn_seq: 1,
      terminal_backend: "hooks_only",
    }),
  );
  // The child reports partway through the watcher's first look, on its second read of the parent's lease.
  const read = s.store.getLease.bind(s.store);
  let reads = 0;
  mock.method(s.store, "getLease", (id: string) => {
    if (id === parent && ++reads === 2) {
      withAgentsStore(s.paths, (agents) => agents.insertMessage(mail(child, parent, "poem done", { kind: "result" })));
    }
    return read(id);
  });
  assert.match((await watchForChildMail({ leaseId: parent, store: s.store, paths: s.paths, pollMs: 10 })) ?? "", /poem done/);
});
