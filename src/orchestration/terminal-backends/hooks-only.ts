import { HungryPaths } from "../../paths.js";
import {
  TerminalBackend,
  TerminalNudgeInput,
  TerminalNudgeResult,
  TerminalSpawnHandle,
} from "./types.js";

/** Default: agents.sqlite + hooks only; child is launched like any normal shell session. */
export const hooksOnlyBackend: TerminalBackend = {
  id: "hooks_only",
  label: "Agents store and hooks only (no PTY integration)",
  available() {
    return true;
  },
  async deliverNudge(
    _paths: HungryPaths,
    _handle: TerminalSpawnHandle,
    _input: TerminalNudgeInput,
  ): Promise<TerminalNudgeResult> {
    return {
      delivered: false,
      detail:
        "hooks_only backend does not inject terminal input; nudge is stored in agents.sqlite and delivered on the next hook (or start a backend that supports wake).",
    };
  },
};