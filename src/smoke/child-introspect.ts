import { probeSingleAccount } from "../collectors/index.js";
import { loadConfig } from "../config/schema.js";
import type { AgentsStore } from "../orchestration/db.js";
import { agentsContextBlock } from "../orchestration/hook-drain.js";
import { buildChildStatus } from "../orchestration/status.js";
import { parseHandle } from "../orchestration/terminal-backends/types.js";
import type { HungryPaths } from "../paths.js";
import type { FsStateStore } from "../state/fs-store.js";
import type { HarnessId } from "../types.js";
import { errorText, type ChildIntrospectionBundle, type QuotaProbe } from "./types.js";

const MAX_TERMINAL_CHARS = 8_000;
const MAX_DEBUG_JSON_CHARS = 4_000;

function trimDebugPayload(payload: unknown): unknown {
  const raw = JSON.stringify(payload) ?? "";
  if (raw.length <= MAX_DEBUG_JSON_CHARS) return payload;
  return { truncated: true, preview: raw.slice(0, MAX_DEBUG_JSON_CHARS) };
}

async function probeQuota(paths: HungryPaths, accountId: string): Promise<QuotaProbe | null> {
  const account = loadConfig(paths).accounts.find((a) => a.id === accountId);
  if (!account || account.collector === "manual") return null;
  try {
    const result = await probeSingleAccount(account, paths);
    return { ...result, debug_payload: trimDebugPayload(result.debug_payload) };
  } catch (err) {
    return { account_id: accountId, ok: false, status: "unreachable", error_msg: errorText(err), readings: [] };
  }
}

export async function buildChildIntrospectionBundle(input: {
  paths: HungryPaths;
  store: FsStateStore;
  agents: AgentsStore;
  harness: HarnessId;
  backend: string;
  parentLeaseId: string;
  rootLeaseId: string;
  childLeaseId: string;
  spawnId: string | null;
  backendHandleJson: string | null;
  terminalCapture: { source: string; text: string } | null;
  probeQuota?: boolean | undefined;
}): Promise<ChildIntrospectionBundle> {
  const { paths, agents, harness, backend, parentLeaseId, rootLeaseId, childLeaseId, terminalCapture } = input;
  const lease = input.store.getLease(childLeaseId);
  if (!lease) throw new Error(`Child lease ${childLeaseId} missing for introspection`);
  const pending = agents.listPendingForHook(parentLeaseId);
  const blockId = parseHandle(input.backendHandleJson).block_id ?? null;
  const output = terminalCapture?.text ?? "";
  return {
    harness,
    backend,
    child_lease_id: childLeaseId,
    parent_lease_id: parentLeaseId,
    root_lease_id: rootLeaseId,
    spawn_id: input.spawnId,
    rex_block_id: blockId,
    child_status: buildChildStatus({
      lease,
      agents,
      paths,
      root_lease_id: rootLeaseId,
      parent_lease_id_for_unread: parentLeaseId,
    }),
    result_message: agents.getLatestResultForChild(childLeaseId),
    recent_messages_from_child: agents.listRecentMessagesFromChild(childLeaseId, 8),
    parent_mail_preview: {
      unread_count: agents.countUnread(parentLeaseId),
      pending_for_hook: pending,
      hook_context_block: agentsContextBlock(pending),
    },
    terminal_output: {
      source: terminalCapture?.source ?? null,
      chars: output.length,
      text: output.slice(-MAX_TERMINAL_CHARS),
    },
    quota_probe: input.probeQuota === false ? null : await probeQuota(paths, lease.account_id),
    cli_hints: [
      "hungry-agents agents status --json",
      `hungry-agents agents tail --child ${childLeaseId} --lines 200`,
      ...(blockId ? [`rex capture -b ${blockId} --trim`] : []),
      ...(harness === "agy"
        ? ["agy usage --json   # run under the child account/profile env if quota looks wrong"]
        : []),
    ],
  };
}
