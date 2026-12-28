/** Prints a smoke report for a person; `--json` prints the report itself. */
import { HARNESS_IDS } from "../types.js";
import type { SmokeCheck, SmokeReport, SmokeSeverity } from "./types.js";

function printCheck(c: SmokeCheck): void {
  const backend = c.backend ? `@${c.backend}` : "";
  const scope = `${c.harness ?? ""}${backend}`;
  process.stdout.write(
    `${c.severity.toUpperCase()} ${scope ? `${scope} ` : ""}${c.id.padEnd(36)} ${c.detail}\n`,
  );
  if (c.hint && c.severity !== "pass") process.stdout.write(`     ↳ ${c.hint}\n`);
}

const WORST_FIRST: SmokeSeverity[] = ["fail", "warn", "skip", "pass"];

/** One row per harness and backend that a matrix run started a child on. */
function printSpawnMatrix(checks: SmokeCheck[]): void {
  process.stderr.write("\n[hungry-agents] spawn matrix summary\n");
  process.stderr.write("harness     backend      spawn   marker   worst\n");
  for (const harness of HARNESS_IDS) {
    for (const backend of ["hooks_only", "rex"]) {
      const cell = checks.filter((c) => c.harness === harness && c.backend === backend);
      if (cell.length === 0) continue;
      const spawn = cell.find((c) => c.id === `live_spawn:${harness}:${backend}`)?.severity ?? "—";
      const marker = cell.find((c) => c.id.endsWith(":marker_in_output"))?.severity ?? "—";
      const worst = WORST_FIRST.find((severity) => cell.some((c) => c.severity === severity));
      process.stderr.write(
        `${harness.padEnd(11)} ${backend.padEnd(12)} ${spawn.padEnd(7)} ${marker.padEnd(8)} ${worst}\n`,
      );
    }
  }
}

export function printSmokeReport(report: SmokeReport): void {
  process.stderr.write(
    `[hungry-agents] smoke mode=${report.mode} harnesses=${report.harnesses.join(",")} backends=${report.backends_tested.join(",")}\n`,
  );
  report.checks.forEach(printCheck);
  process.stdout.write(`\n${report.agent_feedback}\n`);
  if (report.mode === "live_spawn") printSpawnMatrix(report.checks);
}
