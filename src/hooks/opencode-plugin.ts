import { loadConfig } from "../config/schema.js";
import { resolveHungryPaths } from "../paths.js";
import { evaluateHookEvent } from "../scheduler/fuse.js";
import { FsStateStore } from "../state/fs-store.js";
import { DEFAULT_BLOCK_REASON } from "./adapters.js";
import { normalizeOpenCodeHookInput } from "./normalize.js";

function loadFuseContext() {
  const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID;
  if (!leaseId) return null;

  const paths = resolveHungryPaths();
  return {
    leaseId,
    paths,
    config: loadConfig(paths),
    store: new FsStateStore(paths),
  };
}

export const HungryAgentsOpenCodePlugin = async () => {
  return {
    "tool.execute.before": async (
      input: { tool?: string },
      output: { args?: Record<string, unknown> },
    ) => {
      const fuse = loadFuseContext();
      if (!fuse) return;

      const hookInput = normalizeOpenCodeHookInput({
        tool: input?.tool,
        args: output?.args,
      });
      const verdict = evaluateHookEvent(
        fuse.config,
        fuse.store,
        hookInput,
        fuse.paths,
      );
      if (!verdict.allow) {
        throw new Error(verdict.reason ?? DEFAULT_BLOCK_REASON);
      }
    },

    "tool.execute.after": async () => {
      const fuse = loadFuseContext();
      if (!fuse) return;

      evaluateHookEvent(
        fuse.config,
        fuse.store,
        {
          event: "PostToolUse",
          leaseId: fuse.leaseId,
          cwd: process.cwd(),
        },
        fuse.paths,
      );
    },
  };
};

export default HungryAgentsOpenCodePlugin;
