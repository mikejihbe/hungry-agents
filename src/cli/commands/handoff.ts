import { parseArgs } from "node:util";
import { writeExplicitHandoff } from "../../handoff/fallback.js";
import { HungryPaths } from "../../paths.js";
import { FsStateStore } from "../../state/fs-store.js";

export async function tryHandoffCommand(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
  if (subcmd !== "handoff") return false;
  const { values } = parseArgs({
    args: rawArgv.slice(1),
    options: {
      summary: { type: "string" },
      move: { type: "boolean", default: false },
    },
  });
  const summary = values.summary?.trim();
  if (!summary) {
    throw new Error('Say what is left to do: hungry-agents handoff --summary "…"');
  }
  const store = new FsStateStore(paths);
  const leaseId = process.env.HUNGRY_AGENTS_LEASE_ID;
  const lease = leaseId ? store.getLease(leaseId) : null;
  if (!lease) {
    throw new Error(
      "Not inside a managed session. Start one with `hungry-agents open`, or see `hungry-agents handoffs`.",
    );
  }
  const res = writeExplicitHandoff({
    store,
    lease,
    summaryMarkdown: summary,
    move: values.move,
  });
  process.stdout.write(`${res.handoffPath}\n${res.next}\n`);
  return true;
}
