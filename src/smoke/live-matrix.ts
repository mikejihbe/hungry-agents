import { writeFileSync } from "node:fs";
import type { HungryPaths } from "../paths.js";
import { runSmoke } from "./runner.js";
import type { SmokeReport, SmokeRunOptions } from "./types.js";

export interface LiveMatrixReport extends SmokeReport {
  matrix: true;
  spawn_timeout_ms: number;
  output_file: string | null;
}

/** Starts and checks a real child on each harness and backend. */
export async function runLiveSmokeMatrix(
  paths: HungryPaths,
  { preamble, matrixOutput, ...options }: SmokeRunOptions & { preamble?: boolean },
): Promise<LiveMatrixReport> {
  const backends = options.backends ?? ["hooks_only", "rex"];
  const before = preamble ? await runSmoke(paths, { ...options, backends, live: true, strict: false }) : null;
  const matrix = await runSmoke(paths, { ...options, backends, live: true, liveSpawn: true, validateSpawn: true });
  const report: SmokeReport = !before
    ? matrix
    : {
        ...matrix,
        ok: before.ok && matrix.ok,
        checks: [...before.checks, ...matrix.checks],
        agent_feedback: `${before.agent_feedback}\n\n### Spawn matrix\n\n${matrix.agent_feedback}`,
      };
  const full: LiveMatrixReport = {
    ...report,
    matrix: true,
    spawn_timeout_ms: options.spawnTimeoutMs ?? 180_000,
    output_file: matrixOutput ?? null,
  };
  if (matrixOutput) writeFileSync(matrixOutput, JSON.stringify(full, null, 2) + "\n", "utf8");
  return full;
}
