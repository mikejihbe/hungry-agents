#!/usr/bin/env node
/**
 * Minimal Rex CLI stand-in for unit tests (not a full Rex emulator).
 */
import { writeFileSync } from "node:fs";

const args = [...process.argv.slice(2)];

while (args[0] === "-S") args.splice(0, 2);

const cmd = args.shift();
if (!cmd) process.exit(2);

if (cmd === "ls") {
  process.stdout.write("session:fake\n");
  process.exit(0);
}

if (cmd === "send") {
  process.exit(0);
}

if (cmd === "capture") {
  process.stdout.write("line1\nline2\nprompt> \n");
  process.exit(0);
}

if (cmd === "run") {
  let leaseOutFromEnv = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--env" && typeof args[i + 1] === "string") {
      const pair = args[i + 1];
      if (pair.startsWith("HUNGRY_AGENTS_LEASE_OUT_FILE=")) {
        leaseOutFromEnv = pair.slice("HUNGRY_AGENTS_LEASE_OUT_FILE=".length);
      }
    }
  }
  if (leaseOutFromEnv) {
    writeFileSync(
      leaseOutFromEnv,
      "00000000-0000-4000-8000-00000000rex1\n",
    );
  }
  process.stdout.write(
    `${JSON.stringify({
      block_id: "block:fake-rex-child",
      session_id: "session:fake-rex",
    })}\n`,
  );
  process.exit(0);
}

process.stderr.write(`fake-rex: unknown command ${cmd}\n`);
process.exit(1);