import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HungryPaths } from "../paths.js";
import { isProcessAlive } from "../state/fs-store.js";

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