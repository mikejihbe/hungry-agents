import { loadConfig } from "../config/schema.js";
import { StateStore } from "../db/store.js";
import { resolveHungryPaths } from "../paths.js";
import { evaluateHookEvent, NormalizedHookInput } from "../scheduler/fuse.js";

export const HungryAgentsOpenCodePlugin = async () => {
  return {
    "tool.execute.before": async (
      input: { tool?: string },
      output: { args?: Record<string, unknown> },
    ) => {
      const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID;
      if (!leaseId) return;

      const paths = resolveHungryPaths();
      let store: StateStore | null = null;
      try {
        const config = loadConfig(paths);
        store = new StateStore(paths.dbFile);
        const tool = String(input?.tool ?? "").toLowerCase();
        const args = output?.args ?? {};
        const hookInput: NormalizedHookInput = {
          event: "PreToolUse",
          leaseId,
          cwd: process.cwd(),
          toolName: tool,
          category:
            tool === "bash"
              ? "shell"
              : tool === "write" || tool === "edit"
                ? "write"
                : tool === "task"
                  ? "subagent"
                  : "other",
          shellCommand:
            typeof args.command === "string" ? args.command : undefined,
          targetPath:
            typeof args.filePath === "string"
              ? args.filePath
              : typeof args.path === "string"
                ? args.path
                : undefined,
        };
        const verdict = evaluateHookEvent(config, store, hookInput);
        if (!verdict.allow) {
          throw new Error(
            verdict.reason ?? "Blocked by hungry-agents quota fuse",
          );
        }
      } finally {
        store?.close();
      }
    },

    "tool.execute.after": async () => {
      const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID;
      if (!leaseId) return;

      const paths = resolveHungryPaths();
      let store: StateStore | null = null;
      try {
        const config = loadConfig(paths);
        store = new StateStore(paths.dbFile);
        evaluateHookEvent(config, store, {
          event: "PostToolUse",
          leaseId,
          cwd: process.cwd(),
        });
      } finally {
        store?.close();
      }
    },
  };
};

export default HungryAgentsOpenCodePlugin;
