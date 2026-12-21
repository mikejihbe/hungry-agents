import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { HungryPaths } from "../paths.js";
import { tailLogPath } from "./db.js";
import type { ChildProcess } from "node:child_process";

type PtyModule = typeof import("node-pty");

interface WritableSession {
  write(data: string): void;
  kill(): void;
}

export interface PtySpawnParams {
  argv: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  leaseOutFile: string;
}

interface PtySession {
  sessionId: string;
  pid: number;
  io: WritableSession;
  leaseOutFile: string;
  childLeaseId: string | null;
  tailLogPath: string | null;
  exited: boolean;
}

let ptyModule: PtyModule | null | undefined;

async function loadPty(): Promise<PtyModule | null> {
  if (ptyModule !== undefined) return ptyModule;
  try {
    ptyModule = await import("node-pty");
    return ptyModule;
  } catch {
    ptyModule = null;
    return null;
  }
}

function appendTail(path: string | null, data: string): void {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, data, { encoding: "utf8" });
}

export class PtyRegistry {
  private byLease = new Map<string, PtySession>();
  private bySession = new Map<string, PtySession>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private paths: HungryPaths,
    private rootLeaseId: string,
  ) {}

  startLeasePolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.pollLeaseFiles(), 200);
  }

  stopLeasePolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private pollLeaseFiles(): void {
    for (const session of this.bySession.values()) {
      if (session.childLeaseId || session.exited) continue;
      if (!existsSync(session.leaseOutFile)) continue;
      const id = readFileSync(session.leaseOutFile, "utf8").trim();
      if (!id) continue;
      session.childLeaseId = id;
      session.tailLogPath = tailLogPath(
        this.paths,
        this.rootLeaseId,
        id,
      );
      appendTail(
        session.tailLogPath,
        `[hungry-agents] bound child lease ${id.slice(0, 8)}… pid=${session.pid}\n`,
      );
      this.byLease.set(id, session);
    }
  }

  async spawn(params: PtySpawnParams): Promise<{
    sessionId: string;
    pid: number;
    mode: "pty" | "pipe";
  }> {
    const pty = await loadPty();
    const sessionId = crypto.randomUUID();
    const file = params.leaseOutFile;
    const env = { ...params.env } as Record<string, string>;
    const [file0, ...args] = params.argv;
    if (!file0) throw new Error("spawn argv is empty");

    if (pty) {
      const term = pty.spawn(file0, args, {
        name: "hungry-agents-child",
        cwd: params.cwd,
        env,
        cols: 120,
        rows: 40,
      });
      const io: WritableSession = {
        write: (data) => term.write(data),
        kill: () => term.kill(),
      };
      const session: PtySession = {
        sessionId,
        pid: term.pid,
        io,
        leaseOutFile: file,
        childLeaseId: null,
        tailLogPath: null,
        exited: false,
      };
      term.onData((data) => {
        appendTail(session.tailLogPath, data);
      });
      term.onExit(() => {
        session.exited = true;
        if (session.childLeaseId) this.byLease.delete(session.childLeaseId);
        this.bySession.delete(sessionId);
      });
      this.bySession.set(sessionId, session);
      return { sessionId, pid: term.pid, mode: "pty" };
    }

    const { spawn } = await import("node:child_process");
    const child: ChildProcess = spawn(file0, args, {
      cwd: params.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const io: WritableSession = {
      write: (data) => {
        child.stdin?.write(data);
      },
      kill: () => {
        child.kill();
      },
    };
    const session: PtySession = {
      sessionId,
      pid: child.pid ?? 0,
      io,
      leaseOutFile: file,
      childLeaseId: null,
      tailLogPath: null,
      exited: false,
    };
    child.stdout?.on("data", (d) => appendTail(session.tailLogPath, d.toString()));
    child.stderr?.on("data", (d) => appendTail(session.tailLogPath, d.toString()));
    child.on("exit", () => {
      session.exited = true;
      if (session.childLeaseId) this.byLease.delete(session.childLeaseId);
      this.bySession.delete(sessionId);
    });
    this.bySession.set(sessionId, session);
    return { sessionId, pid: child.pid ?? 0, mode: "pipe" };
  }

  nudge(
    childLeaseId: string,
    body: string,
    submit?: boolean,
  ): { delivered: boolean; detail?: string } {
    const session = this.byLease.get(childLeaseId);
    if (!session) {
      return {
        delivered: false,
        detail: `no supervised PTY session for child ${childLeaseId}`,
      };
    }
    if (session.exited) {
      return { delivered: false, detail: "child session already exited" };
    }
    const line = submit ? body + "\r" : body;
    try {
      session.io.write(line);
      appendTail(
        session.tailLogPath,
        `[hungry-agents] nudge (${line.length} bytes)\n`,
      );
      return { delivered: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { delivered: false, detail: msg };
    }
  }

  hasSession(childLeaseId: string): boolean {
    return this.byLease.has(childLeaseId);
  }

  shutdown(): void {
    this.stopLeasePolling();
    for (const session of this.bySession.values()) {
      try {
        session.io.kill();
      } catch {
        /* ignore */
      }
    }
    this.byLease.clear();
    this.bySession.clear();
  }
}