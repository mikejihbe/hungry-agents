import { parseArgs } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHungryPaths } from "../paths.js";
import { HARNESS_IDS, HarnessId } from "../types.js";
import { parseCliFlag } from "../cli/flags.js";
import { runLiveSmokeMatrix } from "./live-matrix.js";
import { SmokeCheck } from "./types.js";

function parseBackendList(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  if (raw.trim() === "all") return ["hooks_only", "rex", "internal"];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseHarnessList(raw: string | undefined): HarnessId[] | undefined {
  if (!raw?.trim()) return undefined;
  const ids = raw
    .split(",")
    .map((s) => parseCliFlag(s.trim()))
    .filter((h): h is HarnessId => h !== null);
  return ids.length ? ids : undefined;
}

function printCheck(c: SmokeCheck): void {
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
    `${tag.padEnd(4)} ${prefix}${c.id.padEnd(40)} ${c.detail}\n`,
  );
  if (c.hint && c.severity !== "pass") {
    process.stdout.write(`     ↳ ${c.hint}\n`);
  }
}

function printMatrixSummary(checks: SmokeCheck[]): void {
  const cells = new Map<string, SmokeSeverityCell>();
  for (const c of checks) {
    if (!c.harness || !c.backend) continue;
    const key = `${c.harness}:${c.backend}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = { harness: c.harness, backend: c.backend, worst: "pass" };
      cells.set(key, cell);
    }
    cell.worst = worstSeverity(cell.worst, c.severity);
    if (c.id.endsWith(":marker_in_output")) {
      cell.marker = c.severity;
    }
    if (/^live_spawn:[^:]+:[^:]+$/.test(c.id)) {
      cell.spawn = c.severity;
    }
  }

  process.stderr.write("\n[hungry-agents] spawn matrix summary\n");
  process.stderr.write(
    "harness     backend      spawn   marker   worst\n",
  );
  for (const h of HARNESS_IDS) {
    for (const b of ["hooks_only", "rex"] as const) {
      const key = `${h}:${b}`;
      const cell = cells.get(key);
      if (!cell) continue;
      process.stderr.write(
        `${h.padEnd(11)} ${b.padEnd(12)} ${(cell.spawn ?? "—").padEnd(7)} ${(cell.marker ?? "—").padEnd(8)} ${cell.worst}\n`,
      );
    }
  }
}

type SmokeSeverityCell = {
  harness: string;
  backend: string;
  worst: "pass" | "warn" | "fail" | "skip";
  spawn?: string;
  marker?: string;
};

function worstSeverity(
  a: SmokeSeverityCell["worst"],
  b: SmokeCheck["severity"],
): SmokeSeverityCell["worst"] {
  const rank = { fail: 4, warn: 3, skip: 2, pass: 1 } as const;
  const bb = b === "skip" ? "skip" : b;
  return rank[bb] > rank[a] ? bb : a;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      json: { type: "boolean", default: false },
      harness: { type: "string" },
      backend: { type: "string" },
      "parent-lease": { type: "string" },
      tier: { type: "string" },
      strict: { type: "boolean", default: false },
      "skip-preamble": { type: "boolean", default: false },
      "spawn-timeout-ms": { type: "string" },
      "spawn-poll-ms": { type: "string" },
      "matrix-output": { type: "string" },
      "no-child-quota-probe": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const harnessFilter =
    parseHarnessList(
      typeof values.harness === "string" ? values.harness : undefined,
    ) ?? ([...HARNESS_IDS] as HarnessId[]);
  if (values.harness && parseHarnessList(values.harness) === undefined) {
    throw new Error(`Invalid --harness (expected ${HARNESS_IDS.join("|")})`);
  }

  const defaultOut = join(
    tmpdir(),
    `hungry-agents-smoke-matrix-${Date.now()}.json`,
  );
  const matrixOutput =
    typeof values["matrix-output"] === "string" &&
    values["matrix-output"].trim()
      ? values["matrix-output"].trim()
      : defaultOut;

  const spawnTimeoutMs = values["spawn-timeout-ms"]
    ? Number(values["spawn-timeout-ms"])
    : process.env.HUNGRY_AGENTS_SPAWN_TIMEOUT_MS
      ? Number(process.env.HUNGRY_AGENTS_SPAWN_TIMEOUT_MS)
      : undefined;

  const paths = resolveHungryPaths();
  const report = await runLiveSmokeMatrix(paths, {
    harnesses: harnessFilter,
    backends: parseBackendList(
      typeof values.backend === "string" ? values.backend : undefined,
    ),
    parentLeaseId:
      typeof values["parent-lease"] === "string"
        ? values["parent-lease"]
        : undefined,
    tier: typeof values.tier === "string" ? values.tier : undefined,
    strict: values.strict === true,
    preamble: values["skip-preamble"] !== true,
    spawnTimeoutMs:
      spawnTimeoutMs && Number.isFinite(spawnTimeoutMs)
        ? spawnTimeoutMs
        : undefined,
    spawnPollMs: values["spawn-poll-ms"]
      ? Number(values["spawn-poll-ms"])
      : undefined,
    matrixOutput,
    childQuotaProbe: values["no-child-quota-probe"] !== true,
  });

  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stderr.write(
      `[hungry-agents] smoke matrix ok=${report.ok} harnesses=${report.harnesses.join(",")} backends=${report.backends_tested.join(",")}\n`,
    );
    process.stderr.write(
      `[hungry-agents] wrote ${report.output_file ?? matrixOutput}\n`,
    );
    for (const c of report.checks) {
      printCheck(c);
    }
    process.stdout.write("\n");
    process.stdout.write(report.agent_feedback);
    process.stdout.write("\n");
    printMatrixSummary(report.checks);
  }

  if (!report.ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});