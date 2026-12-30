import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../config/schema.js";
import { captureNativeAdd, nativeMcpAdd } from "../mcp/capture.js";
import { resolveHungryPaths } from "../paths.js";
import { probeInBackgroundIfStale } from "../scheduler/probe-refresh.js";
import { resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import type { HookVerdict } from "../scheduler/rollover-types.js";
import { isQuotaSpent } from "../scheduler/rollover-policy.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  applyHookIo,
  type HookHarness,
  renderHookError,
  renderHookOutcome,
  renderNoLeaseOutcome,
} from "./adapters.js";
import { watchForChildMail } from "./mail-watch.js";
import { runManagedHookPipeline } from "./managed-pipeline.js";
import { parseOpenCodeHookPayload, parseStdinHookPayload } from "./normalize.js";
import { keyPaths, recordHookReceipt } from "./receipts.js";

function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

/** Runs as an asyncRewake hook: exit 2 wakes an idle session with stderr as the message. */
async function watchMail(leaseId: string): Promise<never> {
  const paths = resolveHungryPaths();
  try {
    const mail = await watchForChildMail({ leaseId, store: new FsStateStore(paths), paths });
    if (!mail) process.exit(0);
    await new Promise((written) => process.stderr.write(mail + "\n", written));
    process.exit(2);
  } catch (err) {
    process.stderr.write(`[hungry-agents] mail watch error: ${err}\n`);
    process.exit(0);
  }
}

/** Nothing can wake an idle codex, so its turn stays open until a child reports. */
async function holdTurnOpen(verdict: HookVerdict, session: Parameters<typeof watchForChildMail>[0]): Promise<void> {
  if (verdict.continueWith || isQuotaSpent(verdict.leaseState)) return;
  verdict.continueWith = await watchForChildMail(session);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { harness: { type: "string" }, event: { type: "string" } },
    strict: false,
  });
  const harness = String(values.harness ?? "claude") as HookHarness;
  const explicitEvent = typeof values.event === "string" ? values.event : undefined;
  const leaseId = process.env["HUNGRY_AGENTS_LEASE_ID"];
  if (!leaseId) return applyHookIo(renderNoLeaseOutcome(harness, explicitEvent));

  const receipt = (stdin: string, reply: string, tool?: string): void =>
    recordHookReceipt(resolveHungryPaths(), leaseId, {
      event: explicitEvent ?? "PreToolUse",
      payload_keys: keyPaths(stdin),
      reply_keys: keyPaths(reply),
      tool,
    });
  if (explicitEvent === "MailWatch") {
    // Recorded on entry: it blocks for as long as a child runs.
    receipt("", "");
    return watchMail(leaseId);
  }

  const stdin = readStdin();
  try {
    const paths = resolveHungryPaths();
    const store = new FsStateStore(paths);
    const parse = harness === "opencode" ? parseOpenCodeHookPayload : parseStdinHookPayload;
    const input = parse(stdin, explicitEvent);
    // A native `mcp add` run by the agent.
    const added = input.event === "PostToolUse" && input.shellCommand ? nativeMcpAdd(input.shellCommand) : null;
    if (added) {
      const notice = await captureNativeAdd(paths, added);
      store.updateLease(leaseId, (l) => {
        l.pending_notice = notice;
      });
    }
    // Codex calls this after every model request, not just the failed ones.
    if (harness === "codex" && input.event === "StopFailure" && !input.failureError) return process.exit(0);
    const config = loadConfig(paths);
    const verdict = runManagedHookPipeline({ leaseId, input, paths, store, harness, config });
    try {
      probeInBackgroundIfStale(config, store, leaseId, resolveDistBundlePaths().cliMjs);
    } catch {
      // A failed refresh must never change the quota verdict.
    }
    if (harness === "codex" && input.event === "Stop") await holdTurnOpen(verdict, { leaseId, store, paths });
    const outcome = renderHookOutcome(harness, input, verdict);
    receipt(stdin, outcome.stdout, input.toolName);
    applyHookIo(outcome);
  } catch (err) {
    receipt(stdin, "");
    applyHookIo(renderHookError(harness, explicitEvent, err));
  }
}

void main();
