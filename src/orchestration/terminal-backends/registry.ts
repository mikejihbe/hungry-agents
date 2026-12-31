import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { resolveDistBundlePaths } from "../../launch/harness-artifacts.js";
import type { HungryPaths } from "../../paths.js";
import type { LeaseRecord } from "../../types.js";
import { tailLogPath } from "../db.js";
import { ensureSupervisor, isSupervisorAlive, supervisorNudge, supervisorSpawnPty } from "../supervisor.js";
import type { SpawnRow } from "../types.js";
import { isInsideRexTerminal, rexServerReachable } from "./rex-cli.js";
import { rexBackend } from "./rex.js";
import {
  notAvailable,
  parseHandle,
  type SpawnPlan,
  type StartedChild,
  type TerminalBackend,
  type TerminalNudgeResult,
} from "./types.js";

/** Default for new spawns until `spawn` chooses another backend explicitly. */
export const DEFAULT_TERMINAL_BACKEND_ID = "hooks_only";

function startInShell({ node, argv, env, interactive }: SpawnPlan): StartedChild {
  // `codex exec` waits for an open stdin to close, and an MCP server's never does.
  const { pid, status } = spawnSync(node, argv, { stdio: [interactive ? "inherit" : "ignore", "inherit", "inherit"], env });
  return { pid: pid ?? null, failed: status !== 0 };
}

function startDetached({ paths, rootLeaseId, spawnId, node, argv, env }: SpawnPlan): StartedChild {
  const tailPath = tailLogPath(paths, rootLeaseId, spawnId);
  mkdirSync(dirname(tailPath), { recursive: true });
  const log = openSync(tailPath, "a");
  try {
    const child = spawn(node, argv, { detached: true, stdio: ["ignore", log, log], env });
    child.unref();
    return { pid: child.pid ?? null, tailPath: () => tailPath };
  } finally {
    closeSync(log);
  }
}

/** agents.sqlite + hooks only; the child is launched like any normal shell session. */
const hooksOnlyBackend: TerminalBackend = {
  id: DEFAULT_TERMINAL_BACKEND_ID,
  label: "Agents store and hooks only (no PTY integration)",
  available: () => true,
  prepare: async (_paths, _rootLeaseId, detach) => detach === true,
  start: (plan) => (plan.detached ? startDetached(plan) : startInShell(plan)),
  deliverNudge: async () => ({
    delivered: false,
    detail:
      "hooks_only backend does not inject terminal input; nudge is stored in agents.sqlite and delivered on the next hook (or start a backend that supports wake).",
  }),
};

/** Built-in supervisor + PTY. Its process must be running for the root lease. */
const internalBackend: TerminalBackend = {
  id: "internal",
  label: "Hungry Agents supervisor (PTY)",
  hasTerminal: true,
  available(paths) {
    const root = process.env["HUNGRY_AGENTS_ROOT_LEASE_ID"];
    return Boolean(root) && isSupervisorAlive(paths, root!);
  },
  async prepare(paths, rootLeaseId, detach) {
    if (!detach) throw new Error('terminal backend "internal" requires --detach (supervisor owns the child PTY)');
    await ensureSupervisor(paths, rootLeaseId, resolveDistBundlePaths());
    return true;
  },
  async start({ paths, rootLeaseId, node, argv, env, leaseOutFile }) {
    const request = { argv: [node, ...argv], env, cwd: process.cwd(), leaseOutFile };
    const pid = await supervisorSpawnPty(paths, rootLeaseId, request);
    return {
      pid,
      handle: { child_pid: pid, mode: "supervised-pty" },
      tailPath: (childLeaseId) => tailLogPath(paths, rootLeaseId, childLeaseId),
    };
  },
  async deliverNudge(paths, handle, input) {
    const root = process.env["HUNGRY_AGENTS_ROOT_LEASE_ID"];
    if (!root) return { delivered: false, detail: "HUNGRY_AGENTS_ROOT_LEASE_ID unset" };
    return supervisorNudge(paths, root, { ...input, child_lease_id: handle.child_lease_id ?? input.child_lease_id });
  },
};

/** An optional integration that lives in a separate package. */
function addonStub(id: string, label: string): TerminalBackend {
  const detail = `${id} add-on not installed (see docs/TERMINAL-BACKENDS.md)`;
  const refuse = async () => {
    throw notAvailable({ id, label });
  };
  return {
    id,
    label,
    available: () => false,
    prepare: refuse,
    start: refuse,
    deliverNudge: async () => ({ delivered: false, detail }),
  };
}

const byId = new Map<string, TerminalBackend>(
  [
    hooksOnlyBackend,
    internalBackend,
    rexBackend,
    addonStub("cmux", "cmux (community backend stub)"),
    addonStub("orca", "Orca terminal integration (optional)"),
  ].map((backend) => [backend.id, backend]),
);

export function resolveTerminalBackend(id: string): TerminalBackend {
  return byId.get(id) ?? hooksOnlyBackend;
}

/** The backend whose terminal this process runs in, if any. */
export function hostBackend(env: NodeJS.ProcessEnv = process.env): TerminalBackend | undefined {
  return [...byId.values()].find((backend) => backend.hostId?.(env));
}

/** The id of the terminal this process runs in, when a backend knows it. */
export const hostTerminalId = (): string | undefined => hostBackend()?.hostId?.(process.env);

/** Shows a session's name on the window this process runs in, if it has one we may name. */
export function nameHostWindow(name: string, previous: string | undefined): void {
  hostBackend()?.name?.(process.env, name, previous);
}

/** Asks each backend where a running session is; null when none can say. */
export function terminalLocator(env: NodeJS.ProcessEnv): (lease: LeaseRecord, pid: number) => string | null {
  const locators = [...byId.values()].flatMap((backend) => backend.locator?.(env) ?? []);
  return (lease, pid) => {
    for (const locate of locators) {
      const where = locate(lease, pid);
      if (where) return where;
    }
    return null;
  };
}

/**
 * Choose spawn terminal backend: explicit flag/env, else Rex when this process
 * is running inside a Rex block and the Rex server answers `rex ls`.
 */
export function resolveSpawnTerminalBackend(
  explicit?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const chosen = explicit?.trim() || env["HUNGRY_AGENTS_TERMINAL_BACKEND"]?.trim();
  if (chosen) return chosen;
  if (!isInsideRexTerminal(env)) return DEFAULT_TERMINAL_BACKEND_ID;
  if (rexServerReachable(env)) {
    if (!env["HUNGRY_AGENTS_QUIET"]) {
      process.stderr.write("[hungry-agents] Spawn terminal backend: rex (inferred from REX_BLOCK)\n");
    }
    return "rex";
  }
  throw new Error(
    "Inside Rex (REX_BLOCK + REX_SERVER) but `rex ls` failed — often agy command sandbox blocking ~/Library. " +
      "Re-run spawn from an unsandboxed shell, pass --terminal-backend hooks_only, or set HUNGRY_AGENTS_TERMINAL_BACKEND=hooks_only.",
  );
}

export function listTerminalBackends(paths: HungryPaths): { id: string; label: string; available: boolean }[] {
  return [...byId.values()].map((b) => ({ id: b.id, label: b.label, available: b.available(paths) }));
}

/** Types a message already in agents.sqlite into the child's terminal, if its backend can. */
export async function deliverNudgeForSpawn(
  paths: HungryPaths,
  spawn: SpawnRow,
  input: { body: string; submit?: boolean },
): Promise<TerminalNudgeResult> {
  const backend = resolveTerminalBackend(spawn.terminal_backend);
  if (!backend.available(paths)) {
    return { delivered: false, detail: `terminal backend "${spawn.terminal_backend}" is not available` };
  }
  if (!spawn.backend_handle_json) return { delivered: false, detail: "no backend handle on spawn record" };
  return backend.deliverNudge(paths, parseHandle(spawn.backend_handle_json), {
    child_lease_id: spawn.child_lease_id,
    ...input,
  });
}
