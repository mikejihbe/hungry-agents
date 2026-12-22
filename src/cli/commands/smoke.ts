import { parseArgs } from "node:util";
import { HungryPaths } from "../../paths.js";
import { runLiveSmokeMatrix } from "../../smoke/live-matrix.js";
import { runSmoke } from "../../smoke/runner.js";
import { HARNESS_IDS, HarnessId } from "../../types.js";
import { parseCliFlag } from "../flags.js";

function parseBackendList(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  if (raw.trim() === "all") return ["hooks_only", "rex", "internal"];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

function parseHarnessList(raw: string | undefined): HarnessId[] | undefined {
  if (!raw?.trim()) return undefined;
  const ids = raw
    .split(",")
    .map((s) => parseCliFlag(s.trim()))
    .filter((h): h is HarnessId => h !== null);
  return ids.length ? ids : undefined;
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
      matrix: { type: "boolean", default: false },
      "validate-spawn": { type: "boolean", default: false },
      "skip-preamble": { type: "boolean", default: false },
      "spawn-timeout-ms": { type: "string" },
      "spawn-poll-ms": { type: "string" },
      "matrix-output": { type: "string" },
      "no-child-quota-probe": { type: "boolean", default: false },
      "parent-lease": { type: "string" },
      tier: { type: "string" },
      strict: { type: "boolean", default: false },
    },
  });

  const harnessFilter =
    parseHarnessList(
      typeof values.harness === "string" ? values.harness : undefined,
    ) ?? ([...HARNESS_IDS] as HarnessId[]);
  if (values.harness && parseHarnessList(values.harness) === undefined) {
    throw new Error(`Invalid --harness (expected ${HARNESS_IDS.join("|")})`);
  }

  const backends = parseBackendList(
    typeof values.backend === "string" ? values.backend : undefined,
  );
  const parentLeaseId =
    typeof values["parent-lease"] === "string"
      ? values["parent-lease"]
      : undefined;
  const tier = typeof values.tier === "string" ? values.tier : undefined;
  const strict = values.strict === true;
  const spawnTimeoutMs = values["spawn-timeout-ms"]
    ? Number(values["spawn-timeout-ms"])
    : undefined;
  const spawnPollMs = values["spawn-poll-ms"]
    ? Number(values["spawn-poll-ms"])
    : undefined;
  const matrixOutput =
    typeof values["matrix-output"] === "string"
      ? values["matrix-output"]
      : undefined;
  const childQuotaProbe = values["no-child-quota-probe"] !== true;

  const report =
    values.matrix === true
      ? await runLiveSmokeMatrix(paths, {
          harnesses: harnessFilter,
          backends,
          parentLeaseId,
          tier,
          strict,
          preamble: values["skip-preamble"] !== true,
          spawnTimeoutMs: spawnTimeoutMs && Number.isFinite(spawnTimeoutMs)
            ? spawnTimeoutMs
            : undefined,
          spawnPollMs:
            spawnPollMs && Number.isFinite(spawnPollMs)
              ? spawnPollMs
              : undefined,
          matrixOutput,
          childQuotaProbe,
        })
      : await runSmoke(paths, {
          harnesses: harnessFilter,
          backends,
          live: values.live === true || values["live-spawn"] === true,
          liveSpawn: values["live-spawn"] === true,
          validateSpawn: values["validate-spawn"] === true,
          spawnTimeoutMs:
            spawnTimeoutMs && Number.isFinite(spawnTimeoutMs)
              ? spawnTimeoutMs
              : undefined,
          spawnPollMs:
            spawnPollMs && Number.isFinite(spawnPollMs)
              ? spawnPollMs
              : undefined,
          matrixOutput,
          parentLeaseId,
          tier,
          strict,
          childQuotaProbe,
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