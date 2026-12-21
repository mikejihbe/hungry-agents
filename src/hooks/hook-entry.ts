import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { resolveHungryPaths } from "../paths.js";
import {
  applyHookIo,
  HookHarness,
  renderHookError,
  renderHookOutcome,
  renderNoLeaseOutcome,
} from "./adapters.js";
import { runManagedHookPipeline } from "./managed-pipeline.js";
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
    const input = parseStdinHookPayload(stdinText, explicitEvent);
    const verdict = runManagedHookPipeline({
      leaseId: leaseId!,
      input,
      paths,
    });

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