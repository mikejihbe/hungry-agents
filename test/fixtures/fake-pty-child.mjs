import { appendFileSync, writeFileSync } from "node:fs";

const leaseOut = process.env.HUNGRY_AGENTS_LEASE_OUT_FILE;
const leaseId = process.env.HUNGRY_AGENTS_FAKE_LEASE_ID ?? "fake-child-lease";
const nudgeLog = process.env.HUNGRY_AGENTS_NUDGE_LOG;

if (leaseOut) {
  writeFileSync(leaseOut, leaseId + "\n", "utf8");
}

process.stdin.on("data", (buf) => {
  if (nudgeLog) appendFileSync(nudgeLog, buf);
});

setTimeout(() => {}, 60_000);