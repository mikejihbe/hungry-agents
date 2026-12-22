import { parseArgs } from "node:util";
import { HungryPaths } from "../../paths.js";
import { runSmoke } from "../../smoke/runner.js";
import { HARNESS_IDS, HarnessId } from "../../types.js";
import { parseCliFlag } from "../flags.js";

function parseBackendList(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  if (raw.trim() === "all") return ["hooks_only", "rex", "internal"];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

export async function runSmokeCommand(
  paths: HungryPaths,
  rawArgv: string[],
): Promise<void> {
  const { values } = parseArgs({
    args: rawArgv.slice(1),
    options: {
      json: { type: "boolean", default: false },
      harness: { type: "string" },
      backend: { type: "string" },
      live: { type: "boolean", default: false },
      "live-spawn": { type: "boolean", default: false },
      "parent-lease": { type: "string" },
      tier: { type: "string" },
      strict: { type: "boolean", default: false },
    },
  });

  const harnessFilter = values.harness
    ? [parseCliFlag(values.harness)!].filter(Boolean)
    : ([...HARNESS_IDS] as HarnessId[]);
  if (values.harness && harnessFilter.length === 0) {
    throw new Error(`Invalid --harness (expected ${HARNESS_IDS.join("|")})`);
  }

  const report = await runSmoke(paths, {
    harnesses: harnessFilter,
    backends: parseBackendList(
      typeof values.backend === "string" ? values.backend : undefined,
    ),
    live: values.live === true || values["live-spawn"] === true,
    liveSpawn: values["live-spawn"] === true,
    parentLeaseId:
      typeof values["parent-lease"] === "string"
        ? values["parent-lease"]
        : undefined,
    tier: typeof values.tier === "string" ? values.tier : undefined,
    strict: values.strict === true,
  });

  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stderr.write(
      `[hungry-agents] smoke mode=${report.mode} harnesses=${report.harnesses.join(",")} backends=${report.backends_tested.join(",")}\n`,
    );
    for (const c of report.checks) {
      const tag =
        c.severity === "pass"
          ? "PASS"
          : c.severity === "warn"
            ? "WARN"
            : c.severity === "skip"
              ? "SKIP"
              : "FAIL";
      const scope = [
        c.harness,
        c.backend && c.backend !== "all" ? `@${c.backend}` : "",
      ]
        .filter(Boolean)
        .join("");
      const prefix = scope ? `${scope} ` : "";
      process.stdout.write(
        `${tag.padEnd(4)} ${prefix}${c.id.padEnd(36)} ${c.detail}\n`,
      );
      if (c.hint && c.severity !== "pass") {
        process.stdout.write(`     ↳ ${c.hint}\n`);
      }
    }
    process.stdout.write("\n");
    process.stdout.write(report.agent_feedback);
    process.stdout.write("\n");
  }

  if (!report.ok) process.exitCode = 1;
}