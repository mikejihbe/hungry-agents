/** Tells whether a session's processes are still running, and are still the ones we started. */
import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import type { LeaseRecord } from "../types.js";

/** How long a harness gets to end on SIGTERM before it is killed. */
export const KILL_AFTER_MS = 5_000;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

const run = (file: string, args: string[]): string =>
  execFileSync(file, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    // `ps` writes times in the caller's zone and language, and two callers may differ.
    env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
  }).trim();

/** A zombie has ended, and stays listed until its parent asks after it. */
const unlessZombie = (state: string | undefined, started: string): string => (state?.startsWith("Z") ? "ended" : started);

const bootId = (): string => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

function linuxStart(pid: number): string {
  // The program's name comes first, in brackets, and may hold anything.
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
  return unlessZombie(fields[0], `${bootId()} ${fields[19]}`);
}

function psStart(pid: number): string {
  const [state, ...started] = run("ps", ["-p", String(pid), "-o", "stat=", "-o", "lstart="]).split(/\s+/);
  return unlessZombie(state, started.join(" "));
}

/**
 * When `pid` started, as this system puts it. It stays the same while the process
 * runs, and a later process given the pid has another. Undefined when the system won't say.
 */
export function startOf(pid: number): string | undefined {
  try {
    if (process.platform === "linux") return linuxStart(pid);
    const query = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate.ToFileTimeUtc()`;
    const started =
      process.platform === "win32"
        ? run("powershell", ["-NoProfile", "-NonInteractive", "-Command", query])
        : psStart(pid);
    return started || undefined;
  } catch {
    return undefined;
  }
}

/** Cloned Linux systems and containers can share a machine id, so there it also names the set of pids we see. */
function linuxMachine(): string {
  const id = readFileSync("/etc/machine-id", "utf8").trim();
  return id && `${id} ${bootId()} ${readlinkSync("/proc/self/ns/pid")}`;
}

/** The system's own id for this machine. */
const MACHINE_ID: Partial<Record<NodeJS.Platform, () => string | undefined>> = {
  linux: linuxMachine,
  darwin: () => /"IOPlatformUUID" = "([^"]+)"/.exec(run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]))?.[1],
  win32: () => /[0-9a-f-]{36}/i.exec(run("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"]))?.[0],
};

let machine: string | undefined;

/** Names this machine for good. Its host name changes with the network, or when someone renames it. */
export function machineId(): string {
  if (machine) return machine;
  try {
    machine = MACHINE_ID[process.platform]?.();
  } catch {
    // The host name will do.
  }
  return (machine ||= hostname());
}

export const isOnThisMachine = (lease: LeaseRecord): boolean =>
  lease.host === hostname() || lease.machine === machineId();

/** Whether the lease names another machine. One known only by an old host name, as leases once were, may be this one. */
const isElsewhere = (lease: LeaseRecord): boolean =>
  !isOnThisMachine(lease) && lease.machine !== undefined && lease.machine !== lease.host;

/** The pid of the session, or of a CLI that outlived it. A quick look, which a reused pid can fool. */
export const livePid = (lease: LeaseRecord, isAlive = isProcessAlive): number | undefined =>
  [lease.pid, lease.harness?.pid ?? 0].find(isAlive);

export interface LiveProcess {
  pid: number;
  /** False when nothing says whether this is still the process we started, so it must not be signalled. */
  sure: boolean;
}

function findProcess(pid: number, started: string | undefined): LiveProcess | null {
  if (!isProcessAlive(pid)) return null;
  const now = startOf(pid);
  if (started && now) return now === started ? { pid, sure: true } : null;
  // It may have ended while we asked.
  return isProcessAlive(pid) ? { pid, sure: false } : null;
}

/** What is left of a session: its own process, else a harness that outlived it. Null once both are gone. */
export function liveProcess(lease: LeaseRecord): LiveProcess | null {
  const over = lease.state === "EXITED";
  if (isElsewhere(lease)) return over ? null : { pid: lease.pid, sure: false };
  const session = findProcess(lease.pid, lease.pid_started);
  // A session records EXITED as its last act, so an unknown process with its pid is a later one.
  if (session && (session.sure || !over)) return session;
  return lease.harness ? findProcess(lease.harness.pid, lease.harness.started) : null;
}
