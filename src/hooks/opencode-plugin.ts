import { resolveHungryPaths } from "../paths.js";
import { DEFAULT_BLOCK_REASON } from "./adapters.js";
import { runManagedHookPipeline } from "./managed-pipeline.js";
import { normalizeOpenCodeHookInput } from "./normalize.js";

function runOpenCodePipeline(
  event: "PreToolUse" | "PostToolUse",
  tool?: string,
  args?: Record<string, unknown>,
) {
  const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID;
  if (!leaseId) return null;

  const paths = resolveHungryPaths();
  const hookInput = normalizeOpenCodeHookInput({
    tool,
    args,
    event,
    leaseId,
    cwd: process.cwd(),
  });

  return runManagedHookPipeline({
    leaseId,
    input: hookInput,
    paths,
  });
}

export const HungryAgentsOpenCodePlugin = async () => {
  return {
    "tool.execute.before": async (
      input: { tool?: string },
      output: { args?: Record<string, unknown> },
    ) => {
      const verdict = runOpenCodePipeline(
        "PreToolUse",
        input?.tool,
        output?.args,
      );
      if (!verdict) return;
      if (!verdict.allow) {
        throw new Error(verdict.reason ?? DEFAULT_BLOCK_REASON);
      }
    },

    "tool.execute.after": async (input: { tool?: string }) => {
      const verdict = runOpenCodePipeline("PostToolUse", input?.tool);
      if (!verdict) return;
      if (!verdict.allow) {
        throw new Error(verdict.reason ?? DEFAULT_BLOCK_REASON);
      }
    },
  };
};

export default HungryAgentsOpenCodePlugin;