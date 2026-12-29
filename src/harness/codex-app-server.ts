/** Where Codex CLI keeps an account, and how to ask it about one. */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AccountSpec } from "../types.js";
import { commandFor } from "./find-binary.js";

export const codexHome = (account: AccountSpec, profileDir: string): string =>
  account.env["CODEX_HOME"] ?? join(profileDir, "codex");

type Call = <T>(method: string, params: unknown) => Promise<T>;

/** Runs a private `codex app-server` for as long as `use` needs it. */
export async function withCodexAppServer<T>(
  binary: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  use: (call: Call) => Promise<T>,
): Promise<T> {
  const child = spawn(...commandFor(binary, ["app-server"]), { env, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map<number, { resolve: (value: never) => void; reject: (err: Error) => void }>();
  const failed = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`codex app-server timed out after ${timeoutMs}ms`)), timeoutMs);
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`codex app-server exited early with code ${code ?? "?"}`));
    });
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    let msg: { id?: number; result?: never; error?: { message?: string } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return; // a log line
    }
    const request = waiting.get(msg.id ?? -1);
    if (msg.error) request?.reject(new Error(msg.error.message ?? "codex app-server error"));
    else request?.resolve(msg.result!);
  });
  let sent = 0;
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const call: Call = (method, params) =>
    new Promise((resolve, reject) => {
      waiting.set(++sent, { resolve, reject });
      send({ id: sent, method, params });
    });
  try {
    return await Promise.race([
      failed,
      (async () => {
        await call("initialize", { clientInfo: { name: "hungry-agents", version: "0.4.0" } });
        send({ method: "initialized" });
        return use(call);
      })(),
    ]);
  } finally {
    child.kill("SIGTERM");
  }
}
