import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../config/schema.js";
import { resolveHungryPaths } from "../paths.js";
import { evaluateHookEvent } from "../scheduler/fuse.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  applyHookIo,
  HookHarness,
  renderHookError,
  renderHookOutcome,
  renderNoLeaseOutcome,
} from "./adapters.js";
import { drainMailboxForHook } from "../orchestration/hook-drain.js";
import { parseStdinHookPayload } from "./normalize.js";

export { classifyTool, parseStdinHookPayload } from "./normalize.js";

function main(): void {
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

  let stdinText = "";
  try {
    stdinText = readFileSync(0, "utf8");
  } catch {
    stdinText = "";
  }

  try {
    const paths = resolveHungryPaths();
    const config = loadConfig(paths);
    const store = new FsStateStore(paths);
    const input = parseStdinHookPayload(stdinText, explicitEvent);
    let verdict = evaluateHookEvent(config, store, input, paths);

    const mailboxContext = drainMailboxForHook({
      leaseId: leaseId!,
      event: input.event,
      store,
      paths,
    });
    if (mailboxContext) {
      verdict = {
        ...verdict,
        systemNotice: [verdict.systemNotice, mailboxContext]
          .filter(Boolean)
          .join("\n\n"),
      };
    }

    // applyHookIo always exits; unknown harnesses get an empty outcome.
    applyHookIo(renderHookOutcome(harness, input, verdict));
  } catch (err) {
    applyHookIo(renderHookError(harness, explicitEvent, err));
  }
}

if (
  process.argv[1] &&
  (process.argv[1].endsWith("hook.mjs") ||
    process.argv[1].endsWith("hook-entry.ts"))
) {
  main();
}
