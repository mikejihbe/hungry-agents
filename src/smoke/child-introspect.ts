import { loadConfig } from "../config/schema.js";
import { probeSingleAccount } from "../collectors/index.js";
import { HungryPaths } from "../paths.js";
import { agentsContextBlock } from "../orchestration/hook-drain.js";
import { AgentsStore } from "../orchestration/db.js";
import { buildChildStatus } from "../orchestration/status.js";
import { ChildSessionStatus } from "../orchestration/types.js";
import { FsStateStore } from "../state/fs-store.js";
import { HarnessId } from "../types.js";
import { CollectorRunResult } from "../collectors/types.js";

const MAX_TERMINAL_CHARS = 8_000;
const MAX_DEBUG_JSON_CHARS = 4_000;

export interface ChildMessageSummary {
  id: string;
  kind: string;
  body: string;
  to_lease_id: string;
  metadata_json: string | null;
  created_at_ms: number;
}

export interface ChildQuotaProbeSummary {
  account_id: string;
  collector: string;
  ok: boolean;
  status: string;
  error_msg: string | null;
  latency_ms: number;
  readings: CollectorRunResult["readings"];
  debug_payload: unknown;
}

export interface ChildIntrospectionBundle {
  harness: HarnessId;
  backend: string;
  child_lease_id: string;
  parent_lease_id: string;
  root_lease_id: string;
  spawn_id: string | null;
  rex_block_id: string | null;
  child_status: ChildSessionStatus;
  result_message: ChildMessageSummary | null;
  recent_messages_from_child: ChildMessageSummary[];
  parent_mail_preview: {
    unread_count: number;
    pending_for_hook: ChildMessageSummary[];
    hook_context_block: string;
  };
  terminal_output: {
    source: string | null;
    chars: number;
    text: string;
  };
  quota_probe: ChildQuotaProbeSummary | null;
  cli_hints: string[];
}

function summarizeMessage(row: {
  id: string;
  kind: string;
  body: string;
  to_lease_id: string;
  metadata_json: string | null;
  created_at_ms: number;
}): ChildMessageSummary {
  return {
    id: row.id,
    kind: row.kind,
    body: row.body,
    to_lease_id: row.to_lease_id,
    metadata_json: row.metadata_json,
    created_at_ms: row.created_at_ms,
  };
}

export function parseRexBlockIdFromHandle(
  backendHandleJson: string | null,
): string | null {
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

function trimDebugPayload(payload: unknown): unknown {
  if (payload === undefined || payload === null) return payload;
  try {
    const raw = JSON.stringify(payload);
    if (raw.length <= MAX_DEBUG_JSON_CHARS) return payload;
    return {
      truncated: true,
      preview: raw.slice(0, MAX_DEBUG_JSON_CHARS),
    };
  } catch {
    return { note: "debug_payload not JSON-serializable" };
  }
}

function buildCliHints(input: {
  child_lease_id: string;
  rex_block_id: string | null;
  harness: HarnessId;
}): string[] {
  const hints = [
    `hungry-agents agents status --json`,
    `hungry-agents agents tail --child ${input.child_lease_id} --lines 200`,
  ];
  if (input.rex_block_id) {
    hints.push(`rex capture -b ${input.rex_block_id} --trim`);
  }
  if (input.harness === "agy") {
    hints.push(
      "agy usage --json   # run under the child account/profile env if quota looks wrong",
    );
  }
  return hints;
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
  probeQuota?: boolean;
}): Promise<ChildIntrospectionBundle> {
  const lease = input.store.getLease(input.childLeaseId);
  if (!lease) {
    throw new Error(`Child lease ${input.childLeaseId} missing for introspection`);
  }

  const child_status = buildChildStatus({
    lease,
    parent_lease_id: input.parentLeaseId,
    agents: input.agents,
    paths: input.paths,
    root_lease_id: input.rootLeaseId,
    parent_lease_id_for_unread: input.parentLeaseId,
  });

  const resultRow = input.agents.getLatestResultForChild(input.childLeaseId);
  const recent = input.agents.listRecentMessagesFromChild(input.childLeaseId, 8);
  const unread_count = input.agents.countUnread(input.parentLeaseId);
  const pending = input.agents.listPendingForHook(input.parentLeaseId);
  const hook_context_block = pending.length
    ? agentsContextBlock(pending)
  : "";

  const rex_block_id = parseRexBlockIdFromHandle(input.backendHandleJson);
  const termText = input.terminalCapture?.text ?? "";
  const trimmed =
    termText.length > MAX_TERMINAL_CHARS
      ? termText.slice(-MAX_TERMINAL_CHARS)
      : termText;

  let quota_probe: ChildQuotaProbeSummary | null = null;
  if (input.probeQuota !== false) {
    const config = loadConfig(input.paths);
    const account = config.accounts.find((a) => a.id === lease.account_id);
    if (account && account.collector !== "manual") {
      try {
        const res = await probeSingleAccount(account, input.paths);
        quota_probe = {
          account_id: account.id,
          collector: account.collector,
          ok: res.ok,
          status: res.status,
          error_msg: res.error_msg,
          latency_ms: res.latency_ms,
          readings: res.readings,
          debug_payload: trimDebugPayload(res.debug_payload),
        };
      } catch (err) {
        quota_probe = {
          account_id: account.id,
          collector: account.collector,
          ok: false,
          status: "err",
          error_msg: err instanceof Error ? err.message : String(err),
          latency_ms: 0,
          readings: [],
          debug_payload: null,
        };
      }
    }
  }

  return {
    harness: input.harness,
    backend: input.backend,
    child_lease_id: input.childLeaseId,
    parent_lease_id: input.parentLeaseId,
    root_lease_id: input.rootLeaseId,
    spawn_id: input.spawnId,
    rex_block_id,
    child_status,
    result_message: resultRow ? summarizeMessage(resultRow) : null,
    recent_messages_from_child: recent.map(summarizeMessage),
    parent_mail_preview: {
      unread_count,
      pending_for_hook: pending.map(summarizeMessage),
      hook_context_block,
    },
    terminal_output: {
      source: input.terminalCapture?.source ?? null,
      chars: termText.length,
      text: trimmed,
    },
    quota_probe,
    cli_hints: buildCliHints({
      child_lease_id: input.childLeaseId,
      rex_block_id,
      harness: input.harness,
    }),
  };
}