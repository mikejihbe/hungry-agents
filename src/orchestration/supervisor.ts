import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HungryPaths } from "../paths.js";
import { isProcessAlive } from "../state/fs-store.js";
import { DistBundlePaths } from "../shims/profile-setup.js";
import { startSupervisorIpcServer } from "./supervisor-server.js";

export function supervisorStateDir(
  paths: HungryPaths,
  rootLeaseId: string,
): string {
  return join(paths.orchestrationDir, rootLeaseId);
}

export function supervisorPidPath(
  paths: HungryPaths,
  rootLeaseId: string,
): string {
  return join(supervisorStateDir(paths, rootLeaseId), "supervisor.pid");
}

export function readSupervisorPid(
  paths: HungryPaths,
  rootLeaseId: string,
): number | null {
  const pidPath = supervisorPidPath(paths, rootLeaseId);
  if (!existsSync(pidPath)) return null;
  const n = Number(readFileSync(pidPath, "utf8").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function isSupervisorAlive(
  paths: HungryPaths,
  rootLeaseId: string,
): boolean {
  const pid = readSupervisorPid(paths, rootLeaseId);
  return pid !== null && isProcessAlive(pid);
}

export function writeSupervisorPid(
  paths: HungryPaths,
  rootLeaseId: string,
  pid: number = process.pid,
): void {
  const dir = supervisorStateDir(paths, rootLeaseId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(supervisorPidPath(paths, rootLeaseId), String(pid) + "\n", "utf8");
}

export function clearSupervisorPid(
  paths: HungryPaths,
  rootLeaseId: string,
): void {
  const pidPath = supervisorPidPath(paths, rootLeaseId);
  if (existsSync(pidPath)) rmSync(pidPath, { force: true });
}

export async function ensureSupervisor(
  paths: HungryPaths,
  rootLeaseId: string,
  bundles: DistBundlePaths,
): Promise<void> {
  if (isSupervisorAlive(paths, rootLeaseId)) return;

  const child = spawn(
    bundles.nodeExecPath,
    [bundles.cliMjs, "supervise", "--root-lease", rootLeaseId],
    {
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
    },
  );
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (isSupervisorAlive(paths, rootLeaseId)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `Supervisor for root lease ${rootLeaseId} did not start within 5s`,
  );
}

export function runSupervisorMain(
  paths: HungryPaths,
  rootLeaseId: string,
): void {
  writeSupervisorPid(paths, rootLeaseId);
  const server = startSupervisorIpcServer(paths, rootLeaseId);
  const cleanup = () => {
    server.stop();
    clearSupervisorPid(paths, rootLeaseId);
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.on("exit", cleanup);
  process.stderr.write(
    `[hungry-agents] Supervisor active for root lease ${rootLeaseId.slice(0, 8)}… (pid ${process.pid})\n`,
  );
}