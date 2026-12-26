import { hasFreshHandoff, hasReported } from "../session/rotation.js";
import { loadConfig } from "../config/schema.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { drainAgentsForHook } from "../orchestration/hook-drain.js";
import { stopWakeDirective } from "./mail-watch.js";
import { canaryNote } from "./canary.js";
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
  harness?: string;
}

/**
 * An agent that stops on a draining account without a handoff would sit at an
 * idle prompt until its quota ran out. Sends it back once to write one.
 */
function handoffNudge(
  store: FsStateStore,
  leaseId: string,
  paths: HungryPaths,
): string | null {
  const lease = store.getLease(leaseId);
  if (!lease || lease.state !== "DRAINING" || lease.handoff_nudged) return null;
  if (hasFreshHandoff(lease, store.handoffFilePath(leaseId))) return null;
  if (hasReported(paths, leaseId)) return null;
  store.updateLease(leaseId, (l) => {
    l.handoff_nudged = true;
  });
  const child = lease.parent_lease_id
    ? "If your assigned task is finished, post the result to your parent instead (post_to_parent); you need no handoff. Otherwise: "
    : "";
  return `[hungry-agents] ${lease.account_id} is close to its quota limit. ${child}Before you stop, record a handoff with checkpoint_handoff (or \`hungry-agents handoff --summary "…"\`), covering what is done and what is left, then end your turn. The session moves to another account by itself.`;
}

/**
 * Single hook path for every harness: fuse verdict, then orchestration inbox drain.
 * Harness adapters only render I/O; they do not re-run fuse or drain rules.
 */
export function runManagedHookPipeline(
  params: ManagedHookPipelineInput,
): HookVerdict {
  const verdict = runPipeline(params);
  const { event } = params.input;
  const canary =
    event === "SessionStart" || event === "Stop" || event === "StopFailure"
      ? null
      : canaryNote("turn");
  return canary
    ? {
        ...verdict,
        systemNotice: [verdict.systemNotice, canary].filter(Boolean).join("\n\n"),
      }
    : verdict;
}

function runPipeline(params: ManagedHookPipelineInput): HookVerdict {
  const paths = params.paths ?? resolveHungryPaths();
  const config = params.config ?? loadConfig(paths);
  const store = params.store ?? new FsStateStore(paths);

  const normalized: NormalizedHookInput = {
    ...params.input,
    leaseId: params.leaseId,
  };

  const sessionId = normalized.sessionId;
  if (sessionId) {
    const lease = store.getLease(params.leaseId);
    if (lease && lease.harness_session_id !== sessionId) {
      store.updateLease(params.leaseId, (l) => {
        l.harness_session_id = sessionId;
      });
    }
  }

  let verdict = evaluateHookEvent(config, store, normalized, paths);

  if (normalized.event === "StopFailure") {
    return verdict;
  }

  if (normalized.event === "Stop" && normalized.stopContinued !== true) {
    const nudge = handoffNudge(store, params.leaseId, paths);
    if (nudge) return { ...verdict, continueWith: nudge };
  }

  // agy and grok take Stop output only as a reason to keep going.
  if (
    normalized.event === "Stop" &&
    (params.harness === "agy" || params.harness === "grok")
  ) {
    // A spent session is about to move; its mail waits for the next account.
    if (verdict.leaseState === "FUSED" || verdict.leaseState === "WRAPPING_UP") {
      return verdict;
    }
    const continueWith = stopWakeDirective({
      leaseId: params.leaseId,
      alreadyContinued: normalized.stopContinued === true,
      store,
      paths,
    });
    return continueWith ? { ...verdict, continueWith } : verdict;
  }

  // agy drops hook text on every other event, so don't consume mail or notices there.
  if (params.harness === "agy") {
    if (
      normalized.event !== "SessionStart" &&
      normalized.event !== "PreInvocation"
    ) {
      return verdict;
    }
    if (normalized.event === "PreInvocation") {
      verdict = onlyOnStateChange(store, params.leaseId, verdict);
    }
  }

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

  // OpenCode runs hooks around every step and tool call.
  if (params.harness === "opencode" && normalized.event !== "SessionStart") {
    verdict = onlyOnStateChange(store, params.leaseId, verdict);
  }

  // Claude and OpenCode get no text on Stop, so leave mail unread for the next event.
  if (
    (params.harness === "claude" || params.harness === "opencode") &&
    normalized.event === "Stop"
  ) {
    return verdict;
  }

  const notice = store.getLease(params.leaseId)?.pending_notice;
  if (notice) {
    verdict = { ...verdict, systemNotice: [verdict.systemNotice, notice].filter(Boolean).join("\n\n") };
    store.updateLease(params.leaseId, (l) => {
      delete l.pending_notice;
    });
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
/** PreInvocation fires before every model call; repeat a quota notice only when the state moves. */
function onlyOnStateChange(
  store: FsStateStore,
  leaseId: string,
  verdict: HookVerdict,
): HookVerdict {
  const lease = store.getLease(leaseId);
  if (!verdict.systemNotice || !lease) return verdict;
  if (lease.notified_state === verdict.leaseState) {
    return { ...verdict, systemNotice: undefined };
  }
  store.updateLease(leaseId, (l) => {
    l.notified_state = verdict.leaseState;
  });
  return verdict;
}
