import { HungryPaths } from "../../paths.js";
import {
  TerminalBackend,
  TerminalNudgeInput,
  TerminalNudgeResult,
  TerminalSpawnHandle,
} from "./types.js";

export function createAddonBackendStub(meta: {
  id: string;
  label: string;
  installHint: string;
}): TerminalBackend {
  return {
    id: meta.id,
    label: meta.label,
    available(_paths: HungryPaths) {
      return false;
    },
    async deliverNudge(
      _paths: HungryPaths,
      _handle: TerminalSpawnHandle,
      _input: TerminalNudgeInput,
    ): Promise<TerminalNudgeResult> {
      return {
        delivered: false,
        detail: `${meta.id} add-on not installed (${meta.installHint})`,
      };
    },
  };
}

/** Optional integrations — implemented in separate packages later, not required for core HA. */
export const rexAddonStub = createAddonBackendStub({
  id: "rex",
  label: "Rex terminal multiplexer",
  installHint: "see docs/TERMINAL-BACKENDS.md",
});

export const cmuxAddonStub = createAddonBackendStub({
  id: "cmux",
  label: "cmux (community backend stub)",
  installHint: "see docs/TERMINAL-BACKENDS.md",
});

export const orcaAddonStub = createAddonBackendStub({
  id: "orca",
  label: "Orca terminal integration (optional)",
  installHint: "see docs/TERMINAL-BACKENDS.md",
});