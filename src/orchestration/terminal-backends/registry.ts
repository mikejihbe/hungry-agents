import type { HungryPaths } from "../../paths.js";
import { isSupervisorAlive, supervisorNudge } from "../supervisor.js";
import type { SpawnRow } from "../types.js";
import { isInsideRexTerminal, rexServerReachable } from "./rex-cli.js";
import { rexBackend } from "./rex.js";
import { parseHandle, type TerminalBackend, type TerminalNudgeResult } from "./types.js";

/** Default for new spawns until `spawn` chooses another backend explicitly. */
export const DEFAULT_TERMINAL_BACKEND_ID = "hooks_only";

/** agents.sqlite + hooks only; the child is launched like any normal shell session. */
const hooksOnlyBackend: TerminalBackend = {
  id: DEFAULT_TERMINAL_BACKEND_ID,
  label: "Agents store and hooks only (no PTY integration)",
  available: () => true,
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
  available(paths) {
    const root = process.env.HUNGRY_AGENTS_ROOT_LEASE_ID;
    return Boolean(root) && isSupervisorAlive(paths, root!);
  },
  async deliverNudge(paths, handle, input) {
    const root = process.env.HUNGRY_AGENTS_ROOT_LEASE_ID;
    if (!root) return { delivered: false, detail: "HUNGRY_AGENTS_ROOT_LEASE_ID unset" };
    return supervisorNudge(paths, root, { ...input, child_lease_id: handle.child_lease_id ?? input.child_lease_id });
  },
};

/** An optional integration that lives in a separate package. */
function addonStub(id: string, label: string): TerminalBackend {
  const detail = `${id} add-on not installed (see docs/TERMINAL-BACKENDS.md)`;
  return { id, label, available: () => false, deliverNudge: async () => ({ delivered: false, detail }) };
}

const byId = new Map<string, TerminalBackend>();

export function registerTerminalBackend(backend: TerminalBackend): void {
  byId.set(backend.id, backend);
}

for (const backend of [
  hooksOnlyBackend,
  internalBackend,
  rexBackend,
  addonStub("cmux", "cmux (community backend stub)"),
  addonStub("orca", "Orca terminal integration (optional)"),
]) {
  registerTerminalBackend(backend);
}

export function resolveTerminalBackend(id: string): TerminalBackend {
  return byId.get(id) ?? hooksOnlyBackend;
}

/**
 * Choose spawn terminal backend: explicit flag/env, else Rex when this process
 * is running inside a Rex block and the Rex server answers `rex ls`.
 */
export function resolveSpawnTerminalBackend(
  paths: HungryPaths,
  explicit?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const chosen = explicit?.trim() || env.HUNGRY_AGENTS_TERMINAL_BACKEND?.trim();
  if (chosen) return chosen;
  if (!isInsideRexTerminal(env)) return DEFAULT_TERMINAL_BACKEND_ID;
  if (rexServerReachable(paths, env)) return "rex";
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
