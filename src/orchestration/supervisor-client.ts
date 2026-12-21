import { HungryPaths } from "../paths.js";
import { supervisorRequest } from "./supervisor-ipc.js";

export async function supervisorPing(
  paths: HungryPaths,
  rootLeaseId: string,
): Promise<boolean> {
  const res = await supervisorRequest(paths, rootLeaseId, { op: "ping" });
  return res.ok && res.result?.pong === true;
}

export async function supervisorSpawnPty(
  paths: HungryPaths,
  rootLeaseId: string,
  input: {
    argv: string[];
    env: NodeJS.ProcessEnv;
    cwd: string;
    leaseOutFile: string;
  },
): Promise<{ pid: number; session_id: string; mode: string }> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.env)) {
    if (v !== undefined) env[k] = v;
  }
  const res = await supervisorRequest(
    paths,
    rootLeaseId,
    {
      op: "spawn_pty",
      argv: input.argv,
      env,
      cwd: input.cwd,
      lease_out_file: input.leaseOutFile,
    },
    15_000,
  );
  if (!res.ok) {
    throw new Error(res.error ?? "supervisor spawn_pty failed");
  }
  const pid = Number(res.result?.pid);
  const session_id = String(res.result?.session_id ?? "");
  const mode = String(res.result?.mode ?? "");
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error("supervisor returned invalid pid");
  }
  return { pid, session_id, mode };
}

export async function supervisorNudge(
  paths: HungryPaths,
  rootLeaseId: string,
  input: { child_lease_id: string; body: string; submit?: boolean },
): Promise<{ delivered: boolean; detail?: string }> {
  const res = await supervisorRequest(paths, rootLeaseId, {
    op: "nudge",
    child_lease_id: input.child_lease_id,
    body: input.body,
    submit: input.submit,
  });
  if (!res.ok) {
    return { delivered: false, detail: res.error ?? "supervisor nudge failed" };
  }
  return {
    delivered: Boolean(res.result?.delivered),
    detail:
      typeof res.result?.detail === "string" ? res.result.detail : undefined,
  };
}