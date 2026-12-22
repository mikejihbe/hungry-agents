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
import { buildChildIntrospectionBundle } from "./child-introspect.js";
import { SmokeCheck } from "./types.js";

export function smokeMarker(harness: HarnessId): string {
  return `SMOKED-${harness}`;
}

export function buildMatrixSpawnPrompt(
  harness: HarnessId,
  backend: string,
): string {
  const marker = smokeMarker(harness);
  const interactive = backend === "rex" || backend === "internal";
  const tail = interactive ? "and stay ready for follow-up." : "then finish.";
  return (
    `SMOKE matrix ${harness}/${backend}: print exactly ${marker} on its own line, ` +
    `then report completion via MCP post_to_parent (kind="result", outcome="succeeded", body="${marker}") ` +
    `or shell: hungry-agents agents post --kind result --outcome succeeded --body "${marker}", ${tail}`
  );
}

export interface PostSpawnValidateOptions {
  harness: HarnessId;
  backend: string;
  parentLeaseId: string;
  spawn: SpawnResult;
  timeoutMs?: number;
  pollMs?: number;
  childQuotaProbe?: boolean;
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
      severity: hasResult ? "pass" : markerFound ? "warn" : "fail",
      detail: hasResult
        ? "Child posted kind=result to agents DB"
        : "No result message from child (prompt may be ignored in headless mode)",
      hint: hasResult
        ? undefined
        : "Headless harness may not run shell; marker pass is still primary signal.",
    });

    const unreadParent = agents.countUnread(parentLeaseId);
    checks.push({
      id: id("parent_unread_result"),
      harness,
      backend,
      severity: hasResult && unreadParent > 0 ? "pass" : hasResult ? "warn" : "skip",
      detail: `unread_to_parent=${unreadParent} (hook drain is separate live check)`,
    });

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