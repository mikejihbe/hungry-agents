#!/usr/bin/env node
/**
 * Minimal Rex CLI stand-in for unit tests (not a full Rex emulator).
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const rawArgs = [...process.argv.slice(2)];
if (process.env.FAKE_REX_LOG) {
  appendFileSync(process.env.FAKE_REX_LOG, JSON.stringify(rawArgs) + "\n");
}

const args = [...rawArgs];
while (args[0] === "-S") args.splice(0, 2);

const cmd = args.shift();
if (!cmd) process.exit(2);

if (cmd === "ls") {
  process.stdout.write("session:fake\n");
  process.exit(0);
}

if (cmd === "send") {
  if (args.includes("--submit")) {
    process.stderr.write("Error: unknown flag: --submit\n");
    process.exit(2);
  }
  process.exit(0);
}

if (cmd === "send-key") {
  process.exit(0);
}

if (cmd === "capture") {
  process.stdout.write("line1\nline2\nprompt> \n");
  process.exit(0);
}

if (cmd === "block" && args[0] === "ls") {
  const blocks = process.env.FAKE_REX_BLOCKS_JSON
    ? JSON.parse(process.env.FAKE_REX_BLOCKS_JSON)
    : [
        {
          block_id: "block:parent",
          window_id: "window:parent",
          label: "shell",
        },
      ];
  process.stdout.write(JSON.stringify({ blocks }) + "\n");
  process.exit(0);
}

if (cmd === "block" && args[0] === "close") {
  process.exit(0);
}

if (cmd === "session" && args[0] === "ls") {
  process.stdout.write(JSON.stringify({ sessions: [{ session_id: "session:fake", label: "work" }] }) + "\n");
  process.exit(0);
}

if (cmd === "window" && args[0] === "ls") {
  process.stdout.write(JSON.stringify({ windows: JSON.parse(process.env.FAKE_REX_WINDOWS_JSON ?? "[]") }) + "\n");
  process.exit(0);
}

if (cmd === "window" && (args[0] === "rename" || args[0] === "move")) {
  process.exit(0);
}

// The flags `rex run --help` lists; anything else must fail as the real one does.
const RUN_FLAGS = {
  "--json": 0, "--keep-open": 0, "--interactive": 0, "--wait": 0, "--focus": 0,
  "--shell": 1, "--split": 1, "--ratio": 1, "-b": 1, "--block": 1, "-s": 1,
  "--session": 1, "-w": 1, "--window": 1, "-c": 1, "--cwd": 1, "--label": 1,
};

if (cmd === "run") {
  let i = 0;
  for (; i < args.length && args[i] !== "--"; i++) {
    const [flag, inline] = args[i].split("=", 2);
    if (!(flag in RUN_FLAGS)) {
      process.stderr.write(`Error: unknown flag: ${flag}\n`);
      process.exit(2);
    }
    if (RUN_FLAGS[flag] && inline === undefined) i++;
  }
  const command = args.slice(i + 1);
  const envFile = command.find((a) => a.includes("rex-env"));
  const env = envFile ? JSON.parse(readFileSync(envFile, "utf8")) : {};
  if (env.HUNGRY_AGENTS_LEASE_OUT_FILE && !process.env.FAKE_REX_SILENT) {
    writeFileSync(
      env.HUNGRY_AGENTS_LEASE_OUT_FILE,
      "00000000-0000-4000-8000-00000000rex1\n",
    );
  }
  process.stdout.write(
    `${JSON.stringify({
      window_id: "window:fake-rex-child",
      block_ids: ["block:fake-rex-child"],
      session_id: "session:fake-rex",
    })}\n`,
  );
  process.exit(0);
}

process.stderr.write(`fake-rex: unknown command ${cmd}\n`);
process.exit(1);