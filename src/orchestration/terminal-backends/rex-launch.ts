/**
 * `rex run` cannot set environment variables, and a new block has none of ours.
 * Rex starts this instead: `rex-launch <env-file> <command> [args…]`. The file
 * keeps values such as API keys off the command line, where any process can read
 * them, and is deleted as soon as it is read.
 */
import { unsignedEnv } from "../../harness/account-home.js";
import { spawn } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";

const [envFile, command, ...args] = process.argv.slice(2);
if (!envFile || !command) {
  process.stderr.write("usage: rex-launch <env-file> <command> [args…]\n");
  process.exit(2);
}

let env: Record<string, string>;
try {
  env = JSON.parse(readFileSync(envFile, "utf8")) as Record<string, string>;
  unlinkSync(envFile);
} catch (err) {
  process.stderr.write(`[hungry-agents] cannot read the launch environment: ${(err as Error).message}\n`);
  process.exit(1);
}

const child = spawn(command, args, { stdio: "inherit", env: { ...unsignedEnv(), ...env } });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (err) => {
  process.stderr.write(`[hungry-agents] cannot start ${command}: ${err.message}\n`);
  process.exit(127);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
