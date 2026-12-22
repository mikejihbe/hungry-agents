import { loadConfig } from "../config/schema.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { drainAgentsForHook } from "../orchestration/hook-drain.js";
import { importContextHookNotice } from "../session/import-context.js";
import { buildHungryAgentsSessionPreamble } from "./session-preamble.js";
import { evaluateHookEvent } from "../scheduler/fuse-engine.js";
import { HookVerdict, NormalizedHookInput } from "../scheduler/fuse-types.js";
import { FsStateStore } from "../state/fs-store.js";
import { HungryConfig } from "../types.js";

export interface ManagedHookPipelineInput {
  leaseId: string;
  input: NormalizedHookInput;
  config?: HungryConfig;
  store?: FsStateStore;
  paths?: HungryPaths;
}

/**
 * Single hook path for every harness: fuse verdict, then orchestration inbox drain.
 * Harness adapters only render I/O; they do not re-run fuse or drain rules.
 */
export function runManagedHookPipeline(
  params: ManagedHookPipelineInput,
): HookVerdict {
  const paths = params.paths ?? resolveHungryPaths();
  const config = params.config ?? loadConfig(paths);
  const store = params.store ?? new FsStateStore(paths);

  const normalized: NormalizedHookInput = {
    ...params.input,
    leaseId: params.leaseId,
  };

  let verdict = evaluateHookEvent(config, store, normalized, paths);

  if (normalized.event === "SessionStart") {
    const parts = [
      buildHungryAgentsSessionPreamble(params.leaseId, config, store),
      importContextHookNotice(),
      verdict.systemNotice,
    ].filter(Boolean);
    if (parts.length > 0) {
      verdict = { ...verdict, systemNotice: parts.join("\n\n") };
    }
  }

  const agentsContext = drainAgentsForHook({
    leaseId: params.leaseId,
    event: normalized.event,
    store,
    paths,
  });
  if (agentsContext) {
    verdict = {
      ...verdict,
      systemNotice: [verdict.systemNotice, agentsContext]
        .filter(Boolean)
        .join("\n\n"),
    };
  }

  return verdict;
}