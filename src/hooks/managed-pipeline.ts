import type { HookHarness } from "./adapters.js";
import { loadConfig } from "../config/schema.js";
import { drainAgentsForHook } from "../orchestration/hook-drain.js";
import { type HungryPaths, resolveHungryPaths } from "../paths.js";
import { evaluateHookEvent } from "../scheduler/rollover-engine.js";
import type { HookVerdict, NormalizedHookInput } from "../scheduler/rollover-types.js";
import { importContextHookNotice } from "../session/import-context.js";
import { hasFreshHandoff, hasReported, isMoving } from "../session/rotation.js";
import { FsStateStore } from "../state/fs-store.js";
import type { HungryConfig, LeaseState } from "../types.js";
import { canaryNote } from "./canary.js";
import { stopWakeDirective } from "./mail-watch.js";
import { buildHungryAgentsSessionPreamble } from "./session-preamble.js";

interface ManagedHookPipelineInput {
  leaseId: string;
  input: NormalizedHookInput;
  config?: HungryConfig;
  store?: FsStateStore;
  paths?: HungryPaths;
  harness?: HookHarness;
}

const joinNotes = (...notes: (string | null | undefined)[]): string | undefined =>
  notes.filter(Boolean).join("\n\n") || undefined;

/**
 * An agent that stops on a draining account without a handoff would sit at an
 * idle prompt until its quota ran out. Sends it back once to write one.
 */
function handoffNudge(store: FsStateStore, leaseId: string, paths: HungryPaths): string | null {
  const lease = store.getLease(leaseId);
  if (!lease || lease.state !== "DRAINING" || lease.handoff_nudged) return null;
  if (hasFreshHandoff(lease, store.handoffFilePath(leaseId))) return null;
  if (hasReported(paths, leaseId)) return null;
  store.updateLease(leaseId, (l) => {
    l.handoff_nudged = true;
  });
  const child = lease.parent_lease_id
    ? "If your assigned task is finished, post the result to your parent instead (post_to_parent); you need no handoff. Otherwise: "
    : "If your task is finished, just end your turn; you need no handoff. Otherwise: ";
  return `[hungry-agents] ${lease.account_id} is close to its quota limit. ${child}Before you stop, record a handoff with checkpoint_handoff (or \`hungry-agents handoff --summary "…"\`), covering what is done and what is left, then end your turn. The session moves to another account by itself.`;
}

/**
 * Single hook path for every harness: quota verdict, then orchestration inbox drain.
 * Harness adapters only render I/O; they do not re-run quota or drain rules.
 */
export function runManagedHookPipeline(params: ManagedHookPipelineInput): HookVerdict {
  const verdict = runPipeline(params);
  if (["SessionStart", "Stop", "StopFailure"].includes(params.input.event)) return verdict;
  const canary = canaryNote("turn");
  return canary ? { ...verdict, systemNotice: joinNotes(verdict.systemNotice, canary) } : verdict;
}

/** What to do when the turn ends, or null when this harness is given its notes as on any other event. */
function atStop(params: ManagedHookPipelineInput, verdict: HookVerdict, store: FsStateStore, paths: HungryPaths): HookVerdict | null {
  const { leaseId, harness, input } = params;
  const nudge = input.stopContinued ? null : handoffNudge(store, leaseId, paths);
  if (nudge) return { ...verdict, continueWith: nudge };
  switch (harness) {
    // Claude, Codex and OpenCode get no text on Stop, so leave mail unread for the next event.
    case "claude":
    case "codex":
    case "opencode":
      return verdict;
    // agy and grok take Stop output only as a reason to keep going.
    case "agy":
    case "grok": {
      const alreadyContinued = input.stopContinued === true;
      const continueWith = stopWakeDirective({ leaseId, alreadyContinued, store, paths });
      return continueWith ? { ...verdict, continueWith } : verdict;
    }
    default:
      return null;
  }
}

/** Notes what this event tells the session. If that fails, it hears it again, which beats never. */
function markTold(store: FsStateStore, leaseId: string, pending?: string, state?: LeaseState): void {
  if (!pending && !state) return;
  try {
    store.updateLease(leaseId, (l) => {
      if (l.pending_notice === pending) delete l.pending_notice;
      if (state) l.notified_state = state;
    });
  } catch {
    // told again on the next event
  }
}

/**
 * The notice and mail left for this session, noting `told` along the way. Both stay
 * where they are when this answer cannot carry them to its model, or the session is
 * about to leave it.
 */
function takeNews({ leaseId, input }: ManagedHookPipelineInput, verdict: HookVerdict, store: FsStateStore, told?: LeaseState): string | undefined {
  const { event, inSubagent } = input;
  const lease = store.getLease(leaseId);
  const held = (event === "PreToolUse" && !verdict.allow) || inSubagent || (lease && isMoving(store, lease));
  const pending = held ? undefined : lease?.pending_notice;
  markTold(store, leaseId, pending, told);
  if (held) return undefined;
  // Last, since it marks the mail as read: a hook killed while it waits for the lease would lose it.
  return joinNotes(pending, drainAgentsForHook({ leaseId, event, store, paths: store.paths }));
}

function runPipeline(params: ManagedHookPipelineInput): HookVerdict {
  const { leaseId, harness, input } = params;
  const { event, sessionId } = input;
  const paths = params.paths ?? resolveHungryPaths();
  const config = params.config ?? loadConfig(paths);
  const store = params.store ?? new FsStateStore(paths);

  if (sessionId && store.getLease(leaseId)?.harness_session_id !== sessionId) {
    store.updateLease(leaseId, (l) => {
      l.harness_session_id = sessionId;
    });
  }

  const verdict = evaluateHookEvent(config, store, { ...input, leaseId }, paths);
  if (event === "StopFailure") return verdict;
  const stopped = event === "Stop" ? atStop(params, verdict, store, paths) : null;
  if (stopped) return stopped;

  const opens = event === "SessionStart";
  // agy drops hook text on every other event, so don't consume mail or notices there.
  if (harness === "agy" && !opens && event !== "PreInvocation") return verdict;

  // These hooks run around every model call, so say a quota notice once per state.
  const repeats = (harness === "agy" || harness === "opencode") && !opens;
  const { notified_state } = store.getLease(leaseId) ?? {};
  const quotaNotice = repeats && notified_state === verdict.leaseState ? undefined : verdict.systemNotice;
  const opening = opens ? [buildHungryAgentsSessionPreamble(leaseId, config, store), importContextHookNotice()] : [];
  const news = takeNews(params, verdict, store, repeats && quotaNotice ? verdict.leaseState : undefined);
  return { ...verdict, systemNotice: joinNotes(...opening, quotaNotice, news) };
}
