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
    const verdict = evaluateHookEvent(config, store, input, paths);

    if (harness === "claude" || harness === "grok" || harness === "agy") {
      applyHookIo(renderHookOutcome(harness, input, verdict));
    }
    process.exit(0);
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