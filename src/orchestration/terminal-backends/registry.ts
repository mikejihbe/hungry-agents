import { HungryPaths } from "../../paths.js";
import { cmuxAddonStub, orcaAddonStub, rexAddonStub } from "./addon-stub.js";
import { hooksOnlyBackend } from "./hooks-only.js";
import { internalBackend } from "./internal.js";
import { TerminalBackend, TerminalBackendId } from "./types.js";

const BUILTIN: TerminalBackend[] = [
  hooksOnlyBackend,
  internalBackend,
  rexAddonStub,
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

export function listTerminalBackends(
  paths: HungryPaths,
): Array<{ id: string; label: string; available: boolean }> {
  return [...byId.values()].map((b) => ({
    id: b.id,
    label: b.label,
    available: b.available(paths),
  }));
}