import { HungryPaths } from "../../paths.js";
import { cmuxAddonStub, orcaAddonStub } from "./addon-stub.js";
import { hooksOnlyBackend } from "./hooks-only.js";
import { internalBackend } from "./internal.js";
import { isInsideRexTerminal, rexServerReachable } from "./rex-cli.js";
import { rexBackend } from "./rex.js";
import { TerminalBackend, TerminalBackendId } from "./types.js";

const BUILTIN: TerminalBackend[] = [
  hooksOnlyBackend,
  internalBackend,
  rexBackend,
  cmuxAddonStub,
  orcaAddonStub,
];

const byId = new Map<TerminalBackendId, TerminalBackend>(
  BUILTIN.map((b) => [b.id, b]),
);

/** Default for new spawns until `spawn` chooses another backend explicitly. */
export const DEFAULT_TERMINAL_BACKEND_ID: TerminalBackendId = "hooks_only";

export function registerTerminalBackend(backend: TerminalBackend): void {
  byId.set(backend.id, backend);
}

export function getTerminalBackend(id: TerminalBackendId): TerminalBackend | null {
  return byId.get(id) ?? null;
}

export function resolveTerminalBackend(
  id: TerminalBackendId | null | undefined,
): TerminalBackend {
  const key = id?.trim() || DEFAULT_TERMINAL_BACKEND_ID;
  return getTerminalBackend(key) ?? hooksOnlyBackend;
}

/**
 * Choose spawn terminal backend: explicit flag/env, else Rex when this process
 * is running inside a Rex block and the Rex server answers `rex ls`.
 */
export function resolveSpawnTerminalBackend(
  paths: HungryPaths,
  explicit?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): TerminalBackendId {
  const fromFlag = explicit?.trim();
  if (fromFlag) return fromFlag;
  const fromEnv = env.HUNGRY_AGENTS_TERMINAL_BACKEND?.trim();
  if (fromEnv) return fromEnv;
  if (isInsideRexTerminal(env)) {
    if (rexServerReachable(paths, env)) {
      return "rex";
    }
    throw new Error(
      'Inside Rex (REX_BLOCK + REX_SERVER) but `rex ls` failed — often agy command sandbox blocking ~/Library. ' +
        "Re-run spawn from an unsandboxed shell, pass --terminal-backend hooks_only, or set HUNGRY_AGENTS_TERMINAL_BACKEND=hooks_only.",
    );
  }
  return DEFAULT_TERMINAL_BACKEND_ID;
}

export function listTerminalBackends(
  paths: HungryPaths,
): Array<{ id: string; label: string; available: boolean }> {
  return [...byId.values()].map((b) => ({
    id: b.id,
    label: b.label,
    available: b.available(paths),
  }));
}