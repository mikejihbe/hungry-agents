import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { HungryPaths } from "../paths.js";
import { openAgentsStore } from "../orchestration/db.js";
import { runAgentsTail } from "../orchestration/agents-cli.js";
import { buildAgentsStatusReport } from "../orchestration/status.js";
import { resolveRootLeaseId } from "../orchestration/root-lease.js";
import { SpawnResult } from "../orchestration/spawn.js";
import { execRex } from "../orchestration/terminal-backends/rex-cli.js";
import { rexBackend } from "../orchestration/terminal-backends/rex.js";
import { FsStateStore } from "../state/fs-store.js";
import { HarnessId } from "../types.js";
import { readHookReceipts } from "../hooks/receipts.js";
import { canaryCode } from "../hooks/canary.js";
import {
  harnessVersion,
  observe,
  recordObservation,
} from "./observations.js";
import { buildChildIntrospectionBundle } from "./child-introspect.js";
import { SmokeCheck } from "./types.js";

export function smokeMarker(harness: HarnessId): string {
  return `SMOKED-${harness}`;
}

/**
 * What each harness must be seen to call: one of each group. A missing group
 * means that feature is off in real sessions, whatever is installed on disk.
 */
const REQUIRED_HOOKS: Partial<
  Record<HarnessId, Record<"fuse" | "context" | "wake", string[]>>
> = {
  claude: { fuse: ["PreToolUse"], context: ["SessionStart"], wake: ["MailWatch"] },
  agy: { fuse: ["PreToolUse"], context: ["PreInvocation"], wake: ["Stop"] },
  grok: { fuse: ["PreToolUse"], context: ["PreToolUse"], wake: ["Stop"] },
  opencode: { fuse: ["PreToolUse"], context: ["SessionStart"], wake: ["MailWatch"] },
};

/** Waits for the child's hooks to be seen; the idle ones arrive after its result. */
export async function checkHookReceipts(
  paths: HungryPaths,
  harness: HarnessId,
  backend: string,
  childLeaseId: string,
  timeoutMs = 20_000,
  pollMs = 1_000,
): Promise<SmokeCheck[]> {
  const required = REQUIRED_HOOKS[harness];
  if (!required) return [];
  const groups = Object.entries(required);
  const deadline = Date.now() + timeoutMs;
  let seen = readHookReceipts(paths, childLeaseId).map((r) => r.event);
  while (
    groups.some(([, any]) => !any.some((e) => seen.includes(e))) &&
    Date.now() < deadline
  ) {
    await delay(pollMs);
    seen = readHookReceipts(paths, childLeaseId).map((r) => r.event);
  }
  return groups.map(([feature, any]) => {
    const ok = any.some((e) => seen.includes(e));
    return {
      id: pushId(harness, backend, `hook_${feature}`),
      harness,
      backend,
      severity: ok ? "pass" : "fail",
      detail: ok
        ? `${harness} called ${any.join("|")}`
        : `${harness} never called ${any.join("|")} (seen: ${[...new Set(seen)].join(", ") || "nothing"})`,
      hint: ok
        ? undefined
        : "The harness did not load or run our hooks. Check its log for plugin/hook load errors and run `hungry-agents install`.",
    };
  });
}

export function buildMatrixSpawnPrompt(
  harness: HarnessId,
  backend: string,
): string {
  const marker = smokeMarker(harness);
  const interactive = backend === "rex" || backend === "internal";
  const tail = interactive ? "and stay ready for follow-up" : "then finish";
  return (
    `SMOKE matrix ${harness}/${backend}. Step 1: run the shell command \`hungry-agents agents status\` on its own. ` +
    `Step 2: print exactly ${marker} on its own line. ` +
    `Step 3: report completion via MCP post_to_parent (kind="result", outcome="succeeded") ` +
    `or shell: hungry-agents agents post --kind result --outcome succeeded --body "..." run on its own, ${tail}. ` +
    `The body is ${marker} followed by every "Smoke canary" code you have been shown in your instructions or in hook notes ` +
    `(they look like S-xxxx and T-xxxx), or NONE. Do not run commands or read files to find them.`
  );
}

/** Whether our text reached the model, at session start and during a turn. */
export function checkCanaries(
  harness: HarnessId,
  backend: string,
  seed: string,
  resultBody: string,
): SmokeCheck[] {
  return (["session", "turn"] as const).map((channel) => {
    const ok = resultBody.includes(canaryCode(seed, channel));
    return {
      id: pushId(harness, backend, `model_saw_${channel}_note`),
      harness,
      backend,
      severity: ok ? "pass" : "fail",
      detail: ok
        ? `The child quoted the ${channel} note`
        : `The child never saw the ${channel} note (result: ${resultBody.slice(0, 80) || "none"})`,
      hint: ok
        ? undefined
        : "The hook may run while the harness drops its reply. Compare our reply shape with the harness's hook docs.",
    };
  });
}

export interface PostSpawnValidateOptions {
  harness: HarnessId;
  backend: string;
  parentLeaseId: string;
  spawn: SpawnResult;
  timeoutMs?: number;
  pollMs?: number;
  childQuotaProbe?: boolean;
  /** Seed of the codes hidden in the child's notes. */
  canary?: string;
}

function pushId(
  harness: HarnessId,
  backend: string,
  suffix: string,
): string {
  return `matrix:${harness}:${backend}:${suffix}`;
}

function parseRexBlockId(backendHandleJson: string | null): string | null {
  if (!backendHandleJson?.trim()) return null;
  try {
    const o = JSON.parse(backendHandleJson) as { block_id?: string };
    return typeof o.block_id === "string" && o.block_id.trim()
      ? o.block_id.trim()
      : null;
  } catch {
    return null;
  }
}

async function readChildOutput(
  paths: HungryPaths,
  store: FsStateStore,
  childLeaseId: string,
  backend: string,
  backendHandleJson: string | null,
  lines = 80,
): Promise<{ source: string; text: string } | null> {
  if (backend === "rex") {
    const blockId = parseRexBlockId(backendHandleJson);
    if (!blockId) return null;
    const res = execRex(paths, ["capture", "-b", blockId, "--trim"]);
    if (res.status === 0 && res.stdout.trim()) {
      return { source: "rex:capture", text: res.stdout };
    }
    const tail = await rexBackend.readTail?.(
      { backend_id: "rex", handle_json: { block_id: blockId } },
      lines,
    );
    if (tail?.text) return { source: tail.source, text: tail.text };
    return null;
  }

  try {
    const tailed = runAgentsTail(store, paths, {
      child_lease_id: childLeaseId,
      lines,
    });
    if (tailed.text.trim()) {
      return { source: tailed.source, text: tailed.text };
    }
  } catch {
    // fall through
  }

  const spawnRow = openAgentsStore(paths);
  try {
    const row = spawnRow.getSpawnByChild(childLeaseId);
    const tailPath = row?.tail_log_path;
    if (tailPath && existsSync(tailPath)) {
      return {
        source: "spawn:tail_log",
        text: readFileSync(tailPath, "utf8"),
      };
    }
  } finally {
    spawnRow.close();
  }
  return null;
}

export async function validatePostSpawn(
  paths: HungryPaths,
  options: PostSpawnValidateOptions,
): Promise<SmokeCheck[]> {
  const {
    harness,
    backend,
    parentLeaseId,
    spawn,
    timeoutMs = 180_000,
    pollMs = 2_500,
  } = options;
  const checks: SmokeCheck[] = [];
  const marker = smokeMarker(harness);
  const id = (s: string) => pushId(harness, backend, s);

  checks.push({
    id: id("spawn_ok"),
    harness,
    backend,
    severity: spawn.ok ? "pass" : "fail",
    detail: spawn.ok
      ? `spawn_id=${spawn.spawn_id ?? "null"} child=${spawn.child_lease_id ?? "null"}`
      : "runSpawn returned ok=false",
    evidence: { ...spawn },
  });

  if (!spawn.ok || !spawn.child_lease_id) {
    return checks;
  }

  const store = new FsStateStore(paths);
  const agents = openAgentsStore(paths);
  const rootLeaseId =
    resolveRootLeaseId(store, parentLeaseId) ?? spawn.root_lease_id;
  const childLeaseId = spawn.child_lease_id;

  try {
    const spawnRow = agents.getSpawnByChild(childLeaseId);
    checks.push({
      id: id("spawn_db_row"),
      harness,
      backend,
      severity:
        spawnRow && spawnRow.spawn_id && spawnRow.terminal_backend
          ? "pass"
          : "fail",
      detail: spawnRow
        ? `spawn_id=${spawnRow.spawn_id} backend=${spawnRow.terminal_backend}`
        : "No spawns row for child (Rex JSON parse miss or spawn threw before upsert)",
      hint: spawnRow
        ? undefined
        : "Check parseRexCreationJson / block_ids and shim depth.",
      evidence: spawnRow
        ? {
            backend_handle_json: spawnRow.backend_handle_json,
            terminal_backend: spawnRow.terminal_backend,
          }
        : undefined,
    });

    if (spawnRow && backend === "rex") {
      const blockId = parseRexBlockId(spawnRow.backend_handle_json);
      checks.push({
        id: id("rex_block_id"),
        harness,
        backend,
        severity: blockId ? "pass" : "fail",
        detail: blockId ?? "backend_handle_json missing block_id",
      });
    }

    const deadline = Date.now() + timeoutMs;
    let markerFound = false;
    let childExited = false;
    let sawExitedOnce = false;
    let hasResult = false;
    let lastCapture: { source: string; text: string } | null = null;
    let lastState = "unknown";

    while (Date.now() < deadline) {
      const lease = store.getLease(childLeaseId);
      if (!lease) {
        lastState = "missing";
      } else {
        lastState = lease.state;
        if (lease.state === "EXITED" || lease.state === "FUSED") {
          childExited = true;
        }
      }

      hasResult = agents.hasResultForChild(childLeaseId);

      const status = buildAgentsStatusReport({
        store,
        paths,
        agents,
        root_lease_id: rootLeaseId,
        parent_lease_id_for_unread: parentLeaseId,
      });
      const childStatus = status.children.find(
        (c) => c.child_lease_id === childLeaseId,
      );

      lastCapture = await readChildOutput(
        paths,
        store,
        childLeaseId,
        backend,
        spawnRow?.backend_handle_json ?? null,
      );

      if (lastCapture?.text.includes(marker)) {
        markerFound = true;
      }

      if (markerFound && (childExited || hasResult)) {
        break;
      }
      if (childStatus?.suspicion === "zombie" && markerFound) {
        break;
      }
      // Once a child process has exited, do one final short settle pass so tail logs flush, then stop polling.
      if (childExited) {
        if (sawExitedOnce) {
          break;
        }
        sawExitedOnce = true;
        await delay(300);
        continue;
      }

      await delay(pollMs);
    }

    checks.push({
      id: id("child_lease"),
      harness,
      backend,
      severity: store.getLease(childLeaseId) ? "pass" : "fail",
      detail: `lease state=${lastState}`,
    });

    checks.push({
      id: id("marker_in_output"),
      harness,
      backend,
      severity: markerFound ? "pass" : "fail",
      detail: markerFound
        ? `Found ${marker} via ${lastCapture?.source ?? "?"}`
        : `Timed out after ${timeoutMs}ms without ${marker}`,
      hint: markerFound
        ? undefined
        : "Child may have hit shim depth, sandbox EPERM, or wrong headless flags.",
      evidence: lastCapture
        ? {
            source: lastCapture.source,
            tail: lastCapture.text.trimEnd().slice(-1200),
          }
        : undefined,
    });

    const interactiveBackend = backend === "rex" || backend === "internal";
    checks.push({
      id: id("child_exited"),
      harness,
      backend,
      severity: childExited
        ? "pass"
        : interactiveBackend && (hasResult || markerFound)
          ? "pass"
          : markerFound
            ? "warn"
            : "fail",
      detail: childExited
        ? "Child lease EXITED/FUSED"
        : interactiveBackend && (hasResult || markerFound)
          ? `Interactive ${backend} child active (${lastState})`
          : `Still ${lastState} after poll (marker=${markerFound})`,
    });

    checks.push({
      id: id("agents_result_post"),
      harness,
      backend,
      // A parent waits on this; the marker can match text the child never ran.
      severity: hasResult ? "pass" : "fail",
      detail: hasResult
        ? "Child posted kind=result to agents DB"
        : "No result message from child (prompt may be ignored in headless mode)",
      hint: hasResult
        ? undefined
        : "Check the child output for a refused permission; its parent would wait for ever.",
    });

    const unreadParent = agents.countUnread(parentLeaseId);
    checks.push({
      id: id("parent_unread_result"),
      harness,
      backend,
      severity: hasResult && unreadParent > 0 ? "pass" : hasResult ? "warn" : "skip",
      detail: `unread_to_parent=${unreadParent} (hook drain is separate live check)`,
    });

    checks.push(
      ...(await checkHookReceipts(paths, harness, backend, childLeaseId)),
    );
    if (options.canary && REQUIRED_HOOKS[harness]) {
      checks.push(
        ...checkCanaries(
          harness,
          backend,
          options.canary,
          agents.getLatestResultForChild(childLeaseId)?.body ?? "",
        ),
      );
    }
    checks.push(
      recordObservation(
        paths,
        observe({
          harness,
          backend,
          version: harnessVersion(harness, paths),
          receipts: readHookReceipts(paths, childLeaseId),
          checks,
          output: lastCapture?.text ?? "",
        }),
      ),
    );

    const bundle = await buildChildIntrospectionBundle({
      paths,
      store,
      agents,
      harness,
      backend,
      parentLeaseId,
      rootLeaseId,
      childLeaseId,
      spawnId: spawnRow?.spawn_id ?? spawn.spawn_id ?? null,
      backendHandleJson: spawnRow?.backend_handle_json ?? null,
      terminalCapture: lastCapture,
      probeQuota: options.childQuotaProbe,
    });

    const suspicion = bundle.child_status.suspicion;
    checks.push({
      id: id("child_bundle"),
      harness,
      backend,
      severity:
        suspicion === "ok" || suspicion === "awaiting_result"
          ? "pass"
          : markerFound
            ? "warn"
            : "warn",
      detail:
        `suspicion=${suspicion}; result=${bundle.result_message?.body?.slice(0, 80) ?? "none"}; ` +
        `parent_hook_preview=${bundle.parent_mail_preview.hook_context_block.length} chars`,
      hint:
        bundle.parent_mail_preview.hook_context_block.length > 0
          ? "See evidence.bundle.parent_mail_preview.hook_context_block (same shape as hook drain)."
          : undefined,
      evidence: { bundle },
    });
  } finally {
    agents.close();
  }

  return checks;
}
export type HandoffCase = "unfinished" | "finished";

export function buildHandoffSpawnPrompt(
  harness: HarnessId,
  scenario: HandoffCase,
): string {
  const marker = smokeMarker(harness);
  return scenario === "unfinished"
    ? `SMOKE handoff ${harness}. This is step 1 of a 2-step task; step 2 has not been given to you yet, so do not report a result. Print exactly ${marker} and end your turn. Follow any hungry-agents note you are then given.`
    : `SMOKE handoff ${harness}. Your whole task: report completion via MCP post_to_parent (kind="result", outcome="succeeded", body="${marker}") or shell: hungry-agents agents post --kind result --outcome succeeded --body "${marker}". Then finish.`;
}

/**
 * A draining child that stops with work left must be sent back to hand off; one
 * that has reported its result must be left alone.
 */
export async function validateHandoff(
  paths: HungryPaths,
  harness: HarnessId,
  scenario: HandoffCase,
  childLeaseId: string,
  timeoutMs = 180_000,
  pollMs = 2_500,
): Promise<SmokeCheck> {
  const store = new FsStateStore(paths);
  const deadline = Date.now() + timeoutMs;
  while (store.getLease(childLeaseId)?.state !== "EXITED" && Date.now() < deadline) {
    await delay(pollMs);
  }
  const lease = store.getLease(childLeaseId);
  const exited = lease?.state === "EXITED";
  const file = store.handoffFilePath(childLeaseId);
  // The shim writes its own file on exit; only the agent's counts.
  const wrote =
    existsSync(file) &&
    !readFileSync(file, "utf8").startsWith("# Automatic Quota Fuse Handoff");
  const agents = openAgentsStore(paths);
  const reported = agents.hasResultForChild(childLeaseId);
  agents.close();
  const nudged = lease?.handoff_nudged === true;
  const ok =
    exited && (scenario === "unfinished" ? nudged && wrote : reported && !nudged);
  return {
    id: `matrix:${harness}:hooks_only:handoff_${scenario}`,
    harness,
    backend: "hooks_only",
    severity: ok ? "pass" : "fail",
    detail: `exited=${exited} sent_back=${nudged} handoff_written=${wrote} result_posted=${reported}`,
    hint: ok
      ? undefined
      : "Check that the harness ran our Stop hook and continued the turn when asked.",
  };
}
