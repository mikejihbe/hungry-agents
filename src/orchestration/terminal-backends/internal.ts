import { HungryPaths } from "../../paths.js";
import {
  TerminalBackend,
  TerminalNudgeInput,
  TerminalNudgeResult,
  TerminalSpawnHandle,
} from "./types.js";

/** Placeholder until the stacked terminal PR lands (`internal` supervisor + PTY). */
export const internalBackend: TerminalBackend = {
  id: "internal",
  label: "Hungry Agents supervisor (PTY)",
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
      detail:
        "internal terminal backend is not in this build; merge the stacked terminal PR or use hooks_only.",
    };
  },
};