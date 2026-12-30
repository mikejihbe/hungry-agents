import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { HungryPaths } from "../paths.js";
import { tailLogPath } from "./db.js";
import type { TerminalNudgeResult } from "./terminal-backends/types.js";

export interface PtySpawnParams {
  argv: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Where the child writes its lease id once it has one. */
  leaseOutFile: string;
}

interface ChildTerminal {
  pid: number;
  write(data: string): void;
  kill(): void;
  onOutput(listener: (data: string) => void): void;
  onExit(listener: () => void): void;
}

interface PtySession {
  terminal: ChildTerminal;
  leaseOutFile: string;
  childLeaseId?: string;
}

/** node-pty 1.1.0 ships the macOS helper it starts children with as not executable. */
function makeSpawnHelperExecutable(): void {
  try {
    const root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
    chmodSync(join(root, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"), 0o755);
  } catch {
    // No prebuilt helper: not macOS, built from source, or not ours to change.
  }
}

/**
 * On Windows node-pty does not listen for errors on the pipe it types into, so a
 * write that fails as a child ends would take the supervisor and every child down.
 */
export function ignoreInputErrors(term: object): void {
  (term as { _agent?: { inSocket?: EventEmitter } })._agent?.inSocket?.on("error", () => {});
}

/** A PTY when node-pty is installed, plain pipes when it is not. */
async function openTerminal(params: PtySpawnParams): Promise<ChildTerminal> {
  const [file, ...args] = params.argv;
  if (!file) throw new Error("spawn argv is empty");
  const options = { cwd: params.cwd, env: params.env };
  const pty = await import("node-pty").catch(() => null);
  if (pty) {
    makeSpawnHelperExecutable();
    const term = pty.spawn(file, args, { ...options, name: "hungry-agents-child", cols: 120, rows: 40 });
    ignoreInputErrors(term);
    return {
      pid: term.pid,
      write: (data) => term.write(data),
      kill: () => term.kill(),
      onOutput: (listener) => void term.onData(listener),
      onExit: (listener) => void term.onExit(listener),
    };
  }
  const child = spawn(file, args, { ...options, stdio: "pipe" });
  return {
    pid: child.pid ?? 0,
    write: (data) => void child.stdin.write(data),
    kill: () => void child.kill(),
    onOutput(listener) {
      child.stdout.on("data", (data) => listener(String(data)));
      child.stderr.on("data", (data) => listener(String(data)));
    },
    onExit: (listener) => void child.on("exit", listener),
  };
}

/** The running children of one root session, and the log of what each printed. */
export class PtyRegistry {
  private sessions = new Set<PtySession>();
  private leasePoll = setInterval(() => this.bindLeases(), 200);

  constructor(
    private paths: HungryPaths,
    private rootLeaseId: string,
  ) {}

  private bindLeases(): void {
    for (const session of this.sessions) {
      if (session.childLeaseId || !existsSync(session.leaseOutFile)) continue;
      const id = readFileSync(session.leaseOutFile, "utf8").trim();
      if (!id) continue;
      session.childLeaseId = id;
      this.log(session, `[hungry-agents] bound child lease ${id.slice(0, 8)}… pid=${session.terminal.pid}\n`);
    }
  }

  private log(session: PtySession, data: string): void {
    if (!session.childLeaseId) return;
    const path = tailLogPath(this.paths, this.rootLeaseId, session.childLeaseId);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, data, "utf8");
  }

  async spawn(params: PtySpawnParams): Promise<number> {
    const terminal = await openTerminal(params);
    const session: PtySession = { terminal, leaseOutFile: params.leaseOutFile };
    this.sessions.add(session);
    terminal.onOutput((data) => this.log(session, data));
    terminal.onExit(() => this.sessions.delete(session));
    return terminal.pid;
  }

  nudge(childLeaseId: string, body: string, submit?: boolean): TerminalNudgeResult {
    const session = [...this.sessions].find((s) => s.childLeaseId === childLeaseId);
    if (!session) return { delivered: false, detail: `no supervised PTY session for child ${childLeaseId}` };
    const line = submit ? body + "\r" : body;
    try {
      session.terminal.write(line);
      this.log(session, `[hungry-agents] nudge (${line.length} bytes)\n`);
      return { delivered: true };
    } catch (err) {
      return { delivered: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  shutdown(): void {
    clearInterval(this.leasePoll);
    for (const { terminal } of this.sessions) {
      try {
        terminal.kill();
      } catch {
        // already gone
      }
    }
    this.sessions.clear();
  }
}
