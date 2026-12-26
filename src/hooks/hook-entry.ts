import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../config/schema.js";
import { captureNativeAdd, nativeMcpAdd } from "../mcp/capture.js";
import { resolveHungryPaths } from "../paths.js";
import { probeInBackgroundIfStale } from "../scheduler/probe-refresh.js";
import { resolveDistBundlePaths } from "../shims/harness-artifacts.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  applyHookIo,
  HookHarness,
  renderHookError,
  renderHookOutcome,
  renderNoLeaseOutcome,
} from "./adapters.js";
import { watchForChildMail } from "./mail-watch.js";
import { runManagedHookPipeline } from "./managed-pipeline.js";
import { keyPaths, recordHookReceipt } from "./receipts.js";
import {
  parseOpenCodeHookPayload,
  parseStdinHookPayload,
} from "./normalize.js";

export { classifyTool, parseStdinHookPayload } from "./normalize.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      harness: { type: "string", default: "claude" },
      event: { type: "string" },
    },
    strict: false,
  });

  const harness = String(values.harness ?? "claude") as HookHarness;
  const explicitEvent =
    typeof values.event === "string" ? values.event : undefined;

  const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID;
  if (!leaseId) {
    applyHookIo(renderNoLeaseOutcome(harness, explicitEvent));
  }

  // hook.mjs without --event is a pre-tool call for every harness.
  const event = explicitEvent ?? "PreToolUse";
  const receipt = (stdin: string, reply: string, tool?: string): void =>
    recordHookReceipt(resolveHungryPaths(), leaseId!, {
      event,
      payload_keys: keyPaths(stdin),
      reply_keys: keyPaths(reply),
      tool,
    });

  // Runs as an asyncRewake hook: exit 2 wakes an idle session with stderr as the message.
  if (explicitEvent === "MailWatch") {
    // Recorded on entry: it blocks for as long as a child runs.
    receipt("", "");
    watchForChildMail({
      leaseId: leaseId!,
      store: new FsStateStore(resolveHungryPaths()),
      paths: resolveHungryPaths(),
    }).then(
      (mail) => {
        if (!mail) process.exit(0);
        process.stderr.write(mail + "\n", () => process.exit(2));
      },
      (err) => {
        process.stderr.write(`[hungry-agents] mail watch error: ${err}\n`);
        process.exit(0);
      },
    );
    return;
  }

  let stdinText = "";
  try {
    stdinText = readFileSync(0, "utf8");
  } catch {
    stdinText = "";
  }

  try {
    const paths = resolveHungryPaths();
    const input =
      harness === "opencode"
        ? parseOpenCodeHookPayload(stdinText, explicitEvent)
        : parseStdinHookPayload(stdinText, explicitEvent);
    // Inside a session our shims are off PATH, so a native `mcp add` is seen here.
    const added = input.event === "PostToolUse" && input.shellCommand ? nativeMcpAdd(input.shellCommand) : null;
    if (added) {
      const notice = await captureNativeAdd(paths, added);
      new FsStateStore(paths).updateLease(leaseId!, (l) => {
        l.pending_notice = notice;
      });
    }
    const verdict = runManagedHookPipeline({
      leaseId: leaseId!,
      input,
      paths,
      harness,
    });

    try {
      probeInBackgroundIfStale(
        loadConfig(paths),
        new FsStateStore(paths),
        paths,
        leaseId!,
        resolveDistBundlePaths().cliMjs,
      );
    } catch {
      // A failed refresh must never change the fuse verdict.
    }

    const outcome = renderHookOutcome(harness, input, verdict);
    receipt(stdinText, outcome.stdout, input.toolName);
    applyHookIo(outcome);
  } catch (err) {
    receipt(stdinText, "");
    applyHookIo(renderHookError(harness, explicitEvent, err));
  }
}

if (
  process.argv[1] &&
  (process.argv[1].endsWith("hook.mjs") ||
    process.argv[1].endsWith("hook-entry.ts"))
) {
  void main();
}