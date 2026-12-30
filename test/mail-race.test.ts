import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { watchForChildMail } from "../src/hooks/mail-watch.js";
import { agentsDbPath, withAgentsStore } from "../src/orchestration/db.js";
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
  // The child reports partway through the watcher's first look, as its own lease is read.
  const read = s.store.getLease.bind(s.store);
  let reads = 0;
  mock.method(s.store, "getLease", (id: string) => {
    if (id === child && ++reads === 1) {
      withAgentsStore(s.paths, (agents) => agents.insertMessage(mail(child, parent, "poem done", { kind: "result" })));
    }
    return read(id);
  });
  assert.match((await watchForChildMail({ leaseId: parent, store: s.store, paths: s.paths, pollMs: 10 })) ?? "", /poem done/);
});

test("a database another process is writing before WAL is on still opens", async () => {
  const s = sandbox();
  mkdirSync(join(agentsDbPath(s.paths), ".."), { recursive: true });
  // Holds the write lock of a new database, as the first process to open one does.
  const writer = spawn(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec("BEGIN IMMEDIATE; CREATE TABLE held (x)");
       console.log("held");
       setTimeout(() => db.exec("COMMIT"), 300);`,
      agentsDbPath(s.paths),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const exited = once(writer, "exit");
  await once(writer.stdout, "data");
  assert.equal(withAgentsStore(s.paths, (agents) => agents.countUnread("parent")), 0);
  await exited;
});
