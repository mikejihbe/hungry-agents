import { loadConfig } from "../config/schema.js";
import { resolveHungryPaths } from "../paths.js";
import { evaluateHookEvent } from "../scheduler/fuse.js";
import { FsStateStore } from "../state/fs-store.js";
import { normalizeOpenCodeHookInput } from "./normalize.js";

export const HungryAgentsOpenCodePlugin = async () => {
  return {
    "tool.execute.before": async (
      input: { tool?: string },
      output: { args?: Record<string, unknown> },
    ) => {
      const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID;
      if (!leaseId) return;

      const paths = resolveHungryPaths();
      const config = loadConfig(paths);
      const store = new FsStateStore(paths);
      const hookInput = normalizeOpenCodeHookInput({
        tool: input?.tool,
        args: output?.args,
      });
      const verdict = evaluateHookEvent(config, store, hookInput, paths);
      if (!verdict.allow) {
        throw new Error(
          verdict.reason ?? "Blocked by hungry-agents quota fuse",
        );
      }
    },

    "tool.execute.after": async () => {
      const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID;
      if (!leaseId) return;

      const paths = resolveHungryPaths();
      const config = loadConfig(paths);
      const store = new FsStateStore(paths);
      evaluateHookEvent(
        config,
        store,
        {
          event: "PostToolUse",
          leaseId,
          cwd: process.cwd(),
        },
        paths,
      );
    },
  };
};

export default HungryAgentsOpenCodePlugin;