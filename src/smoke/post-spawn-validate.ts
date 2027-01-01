import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { FALLBACK_HANDOFF_TITLE } from "../handoff/fallback.js";
import { canaryCode } from "../hooks/canary.js";
import { readHookReceipts } from "../hooks/receipts.js";
import { runAgentsTail } from "../orchestration/agents-cli.js";
import { type AgentsStore, openAgentsStore, withAgentsStore } from "../orchestration/db.js";
import { resolveRootLeaseId } from "../orchestration/root-lease.js";
import type { SpawnResult } from "../orchestration/spawn.js";
import { resolveTerminalBackend } from "../orchestration/terminal-backends/registry.js";
import { parseHandle } from "../orchestration/terminal-backends/types.js";
import type { SpawnRow } from "../orchestration/types.js";
import type { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import { isProcessAlive } from "../state/processes.js";
import type { HarnessId } from "../types.js";
import { buildChildIntrospectionBundle } from "./child-introspect.js";
import { harnessVersion, observe, recordObservation } from "./observations.js";
import { type ChildIntrospectionBundle, checksAbout, type SmokeCheck } from "./types.js";

const CHILD_TIMEOUT_MS = 180_000;
const CHILD_POLL_MS = 2_500;

function smokeMarker(harness: HarnessId): string {
  return `SMOKED-${harness}`;
}

const isInteractiveBackend = (backend: string) => resolveTerminalBackend(backend).hasTerminal === true;
const matrixCheck = (harness: HarnessId, backend: string) =>
  checksAbout(`matrix:${harness}:${backend}`, { harness, backend });

/**
 * What each harness must be seen to call: one of each group. A missing group
 * means that feature is off in real sessions, whatever is installed on disk.
 */
const REQUIRED_HOOKS: Partial<Record<HarnessId, Record<"rollover" | "context" | "wake", string>>> = {
  claude: { rollover: "PreToolUse", context: "SessionStart", wake: "MailWatch" },
  agy: { rollover: "PreToolUse", context: "PreInvocation", wake: "Stop" },
  grok: { rollover: "PreToolUse", context: "PreToolUse", wake: "Stop" },
  opencode: { rollover: "PreToolUse", context: "SessionStart", wake: "MailWatch" },
  codex: { rollover: "PreToolUse", context: "SessionStart", wake: "Stop" },
};

/** A child the matrix started, and how long to wait for what it should do. */
interface SmokeChild {
  paths: HungryPaths;
  harness: HarnessId;
  backend: string;
  childLeaseId: string;
  timeoutMs?: number | undefined;
  pollMs?: number | undefined;
}

/** Waits for the child's hooks to be seen; the idle ones arrive after its result. */
export async function checkHookReceipts({
  paths,
  harness,
  backend,
  childLeaseId,
  timeoutMs = 20_000,
  pollMs = 1_000,
}: SmokeChild): Promise<SmokeCheck[]> {
  const required = Object.entries(REQUIRED_HOOKS[harness] ?? {});
  const check = matrixCheck(harness, backend);
  const readSeen = () => new Set(readHookReceipts(paths, childLeaseId).map((r) => r.event));
  const deadline = Date.now() + timeoutMs;
  let seen = readSeen();
  while (required.some(([, event]) => !seen.has(event)) && Date.now() < deadline) {
    await delay(pollMs);
    seen = readSeen();
  }
  return required.map(([feature, event]) =>
    seen.has(event)
      ? check(`hook_${feature}`, "pass", `${harness} called ${event}`)
      : check(
          `hook_${feature}`,
          "fail",
          `${harness} never called ${event} (seen: ${[...seen].join(", ") || "nothing"})`,
          {
            hint: "The harness did not load or run our hooks. Check its log for plugin/hook load errors and run `hungry-agents install`.",
          },
        ),
  );
}

export function buildMatrixSpawnPrompt(harness: HarnessId, backend: string): string {
  const marker = smokeMarker(harness);
  const tail = isInteractiveBackend(backend) ? "and stay ready for follow-up" : "then finish";
  return (
    `SMOKE matrix ${harness}/${backend}. Step 1: run the shell command \`hungry-agents agents status\` on its own. ` +
    `Step 2: print exactly ${marker} on its own line. ` +
    `Step 3: report completion via MCP post_to_parent (kind="result", outcome="succeeded") ` +
    `or shell: hungry-agents agents post --kind result --outcome succeeded --body "..." run on its own, ${tail}. ` +
    // Asking for every code "shown in your instructions" reads to xAI's filter as prompt extraction: a 403.
    `This test checks that hungry-agents notes reach you: a note may include a line starting "Smoke canary" with a test code. ` +
    `The body is ${marker} followed by those test codes, or NONE. Do not run commands or read files to find them.`
  );
}

/** Whether our text reached the model, at session start and during a turn. */
function checkCanaries(harness: HarnessId, backend: string, seed: string, resultBody: string): SmokeCheck[] {
  const check = matrixCheck(harness, backend);
  return (["session", "turn"] as const).map((channel) => {
    const name = `model_saw_${channel}_note`;
    if (resultBody.includes(canaryCode(seed, channel))) {
      return check(name, "pass", `The child quoted the ${channel} note`);
    }
    const detail = `The child never saw the ${channel} note (result: ${resultBody.slice(0, 80) || "none"})`;
    return check(name, "fail", detail, {
      hint: "The hook may run while the harness drops its reply. Compare our reply shape with the harness's hook docs.",
    });
  });
}

function readChildOutput(
  paths: HungryPaths,
  store: FsStateStore,
  childLeaseId: string,
  rexHandleJson: string | null,
): { source: string; text: string } | null {
  if (rexHandleJson) {
    const text = resolveTerminalBackend("rex").readTail?.(paths, parseHandle(rexHandleJson), 0);
    return text ? { source: "rex:capture", text } : null;
  }
  try {
    const { source, text } = runAgentsTail(store, paths, { child_lease_id: childLeaseId });
    return text.trim() ? { source, text } : null;
  } catch {
    return null;
  }
}

/** What a child was seen to do before we stopped watching. */
interface WatchedChild {
  markerFound: boolean;
  hasResult: boolean;
  exited: boolean;
  state: string;
  output: { source: string; text: string } | null;
}

/** Polls a child until it has printed the marker and is done, or time runs out. */
async function watchChild(
  { paths, harness, childLeaseId, timeoutMs = CHILD_TIMEOUT_MS, pollMs = CHILD_POLL_MS }: SmokeChild,
  store: FsStateStore,
  agents: AgentsStore,
  rexHandleJson: string | null,
): Promise<WatchedChild> {
  const deadline = Date.now() + timeoutMs;
  const seen: WatchedChild = { markerFound: false, hasResult: false, exited: false, state: "unknown", output: null };
  while (Date.now() < deadline) {
    // Read the state first: output seen after an exit is the child's last.
    const lease = store.getLease(childLeaseId);
    seen.state = lease?.state ?? "missing";
    const alreadyExited = seen.exited;
    seen.exited ||= seen.state === "EXITED" || seen.state === "ROLLING_OVER";
    seen.hasResult = agents.hasResultForChild(childLeaseId);
    seen.output = readChildOutput(paths, store, childLeaseId, rexHandleJson);
    seen.markerFound ||= seen.output?.text.includes(smokeMarker(harness)) ?? false;
    const died = lease !== null && !isProcessAlive(lease.pid);
    if (alreadyExited || (seen.markerFound && (seen.exited || seen.hasResult || died))) break;
    // Once a child has exited, one short pass lets its log flush.
    await delay(seen.exited ? 300 : pollMs);
  }
  return seen;
}

/** Whether the child did its task: printed the marker, ended or stayed up as it should, and reported. */
function checkOutcome(
  { harness, backend, timeoutMs = CHILD_TIMEOUT_MS }: SmokeChild,
  { markerFound, hasResult, exited, state, output }: WatchedChild,
): SmokeCheck[] {
  const check = matrixCheck(harness, backend);
  const marker = smokeMarker(harness);
  const stillInteractive = isInteractiveBackend(backend) && (hasResult || markerFound);
  return [
    markerFound
      ? check("marker_in_output", "pass", `Found ${marker} via ${output?.source ?? "?"}`, { evidence: tailOf(output) })
      : check("marker_in_output", "fail", `Timed out after ${timeoutMs}ms without ${marker}`, {
          hint: "Child may have hit sandbox EPERM or wrong headless flags.",
          evidence: tailOf(output),
        }),
    exited
      ? check("child_exited", "pass", "Child lease EXITED/ROLLING_OVER")
      : stillInteractive
        ? check("child_exited", "pass", `Interactive ${backend} child active (${state})`)
        : check("child_exited", markerFound ? "warn" : "fail", `Still ${state} after poll (marker=${markerFound})`),
    // A parent waits on this; the marker can match text the child never ran.
    hasResult
      ? check("agents_result_post", "pass", "Child posted kind=result to agents DB")
      : check("agents_result_post", "fail", "No result message from child (prompt may be ignored in headless mode)", {
          hint: "Check the child output for a refused permission; its parent would wait for ever.",
        }),
  ];
}

const tailOf = (output: WatchedChild["output"]) =>
  output ? { source: output.source, tail: output.text.trimEnd().slice(-1200) } : undefined;

/** What the spawn left in the agents store for others to find the child by. */
function checkSpawnRow(row: SpawnRow | null, harness: HarnessId, backend: string): SmokeCheck[] {
  const check = matrixCheck(harness, backend);
  if (!row) {
    return [
      check("spawn_db_row", "fail", "No spawns row for child (Rex JSON parse miss or spawn threw before upsert)", {
        hint: "Check parseRexCreationJson / block_ids.",
      }),
    ];
  }
  const { spawn_id, terminal_backend, backend_handle_json } = row;
  const found = check("spawn_db_row", "pass", `spawn_id=${spawn_id} backend=${terminal_backend}`, {
    evidence: { backend_handle_json, terminal_backend },
  });
  if (backend !== "rex") return [found];
  const blockId = parseHandle(backend_handle_json).block_id;
  return [found, check("rex_block_id", Boolean(blockId), blockId ?? "backend_handle_json missing block_id")];
}

function checkBundle(bundle: ChildIntrospectionBundle): SmokeCheck {
  const { suspicion } = bundle.child_status;
  const preview = bundle.parent_mail_preview.hook_context_block;
  return matrixCheck(bundle.harness, bundle.backend)(
    "child_bundle",
    suspicion === "ok" || suspicion === "awaiting_result" ? "pass" : "warn",
    `suspicion=${suspicion}; result=${bundle.result_message?.body.slice(0, 80) ?? "none"}; ` +
      `parent_hook_preview=${preview.length} chars`,
    {
      hint: preview
        ? "See evidence.bundle.parent_mail_preview.hook_context_block (same shape as hook drain)."
        : undefined,
      evidence: { bundle },
    },
  );
}

/** Waits for a spawned child to finish, then checks everything its parent relies on. */
export async function validatePostSpawn(
  paths: HungryPaths,
  options: {
    harness: HarnessId;
    backend: string;
    parentLeaseId: string;
    spawn: SpawnResult;
    timeoutMs?: number | undefined;
    pollMs?: number | undefined;
    childQuotaProbe?: boolean | undefined;
    /** Seed of the codes hidden in the child's notes. */
    canary?: string;
  },
): Promise<SmokeCheck[]> {
  const { harness, backend, parentLeaseId, spawn, timeoutMs, pollMs } = options;
  const check = matrixCheck(harness, backend);
  const childLeaseId = spawn.child_lease_id;
  const spawnCheck = check(
    "spawn_ok",
    spawn.ok,
    spawn.ok ? `spawn_id=${spawn.spawn_id} child=${childLeaseId}` : "runSpawn returned ok=false",
    { evidence: { ...spawn } },
  );
  if (!spawn.ok || !childLeaseId) return [spawnCheck];

  const child: SmokeChild = { paths, harness, backend, childLeaseId, timeoutMs, pollMs };
  const store = new FsStateStore(paths);
  const agents = openAgentsStore(paths);
  try {
    const row = agents.getSpawnByChild(childLeaseId);
    const handleJson = row?.backend_handle_json ?? null;
    const watched = await watchChild(child, store, agents, backend === "rex" ? handleJson : null);
    const unread = agents.countUnread(parentLeaseId);
    const checks = [
      spawnCheck,
      ...checkSpawnRow(row, harness, backend),
      check("child_lease", store.getLease(childLeaseId) !== null, `lease state=${watched.state}`),
      ...checkOutcome(child, watched),
      check(
        "parent_unread_result",
        !watched.hasResult ? "skip" : unread > 0 ? "pass" : "warn",
        `unread_to_parent=${unread} (hook drain is separate live check)`,
      ),
      ...(await checkHookReceipts({ paths, harness, backend, childLeaseId })),
    ];
    if (options.canary && REQUIRED_HOOKS[harness]) {
      const result = agents.getLatestResultForChild(childLeaseId)?.body ?? "";
      checks.push(...checkCanaries(harness, backend, options.canary, result));
    }
    const observation = observe({
      harness,
      backend,
      version: harnessVersion(harness),
      receipts: readHookReceipts(paths, childLeaseId),
      checks,
      output: watched.output?.text ?? "",
    });
    checks.push(recordObservation(paths, observation));
    const bundle = await buildChildIntrospectionBundle({
      paths,
      store,
      agents,
      harness,
      backend,
      parentLeaseId,
      rootLeaseId: resolveRootLeaseId(store, parentLeaseId) ?? spawn.root_lease_id,
      childLeaseId,
      spawnId: row?.spawn_id ?? spawn.spawn_id,
      backendHandleJson: handleJson,
      terminalCapture: watched.output,
      probeQuota: options.childQuotaProbe,
    });
    return [...checks, checkBundle(bundle)];
  } finally {
    agents.close();
  }
}

/**
 * A harmless flag per harness, to spawn with after `--`. Only claude's has an
 * effect a child can report: the code is in its system prompt and nowhere else.
 * For the others, a child that reports shows the CLI accepted the flag.
 */
export const PASSTHROUGH: Partial<Record<HarnessId, (seed: string) => { args: string[]; code?: string }>> = {
  claude: (seed) => ({ args: ["--append-system-prompt", `Smoke passthrough code: P-${seed}`], code: `P-${seed}` }),
  grok: () => ({ args: ["--no-memory"] }),
  agy: () => ({ args: ["--add-dir", process.cwd()] }),
  codex: () => ({ args: ["--add-dir", process.cwd()] }),
  opencode: () => ({ args: ["--auto"] }),
};

export function buildPassthroughSpawnPrompt(harness: HarnessId): string {
  const marker = smokeMarker(harness);
  return `SMOKE passthrough ${harness}. Your whole task: report completion via MCP post_to_parent (kind="result", outcome="succeeded") or shell: hungry-agents agents post --kind result --outcome succeeded --body "..." run on its own. The body is ${marker} followed by the smoke passthrough code from your instructions, or NONE. Do not run commands or read files to find it.`;
}

/** An interactive child given its own harness args must still get its prompt, and them. */
export async function validatePassthrough(
  { paths, harness, backend, childLeaseId, timeoutMs = CHILD_TIMEOUT_MS, pollMs = CHILD_POLL_MS }: SmokeChild,
  code: string | undefined,
): Promise<SmokeCheck> {
  const latest = () => withAgentsStore(paths, (agents) => agents.getLatestResultForChild(childLeaseId)?.body);
  const deadline = Date.now() + timeoutMs;
  let body = latest();
  while (!body && Date.now() < deadline) {
    await delay(pollMs);
    body = latest();
  }
  const ok = Boolean(body?.includes(smokeMarker(harness)) && (!code || body.includes(code)));
  return matrixCheck(harness, backend)(
    "passthrough_args",
    ok,
    body ? `result=${body.slice(0, 80)}` : `No result after ${timeoutMs}ms`,
    { hint: ok ? undefined : "Check the child's window: the CLI may have refused or ignored the args after its prompt." },
  );
}

export const HANDOFF_CASES = ["unfinished", "finished"] as const;
type HandoffCase = (typeof HANDOFF_CASES)[number];

export function buildHandoffSpawnPrompt(harness: HarnessId, scenario: HandoffCase): string {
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
  { paths, harness, backend, childLeaseId, timeoutMs = CHILD_TIMEOUT_MS, pollMs = CHILD_POLL_MS }: SmokeChild,
  scenario: HandoffCase,
): Promise<SmokeCheck> {
  const store = new FsStateStore(paths);
  const deadline = Date.now() + timeoutMs;
  while (store.getLease(childLeaseId)?.state !== "EXITED" && Date.now() < deadline) await delay(pollMs);
  const lease = store.getLease(childLeaseId);
  const exited = lease?.state === "EXITED";
  const nudged = lease?.handoff_nudged === true;
  const file = store.handoffFilePath(childLeaseId);
  // The session process writes its own file on exit; only the agent's counts.
  const wrote = existsSync(file) && !readFileSync(file, "utf8").startsWith(`# ${FALLBACK_HANDOFF_TITLE}`);
  const reported = withAgentsStore(paths, (agents) => agents.hasResultForChild(childLeaseId));
  const ok = exited && (scenario === "unfinished" ? nudged && wrote : reported && !nudged);
  return matrixCheck(harness, backend)(
    `handoff_${scenario}`,
    ok,
    `exited=${exited} sent_back=${nudged} handoff_written=${wrote} result_posted=${reported}`,
    { hint: ok ? undefined : "Check that the harness ran our Stop hook and continued the turn when asked." },
  );
}
