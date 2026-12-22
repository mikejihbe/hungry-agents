import { writeFileSync } from "node:fs";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { HARNESS_IDS, HarnessId } from "../types.js";
import { runSmoke } from "./runner.js";
import {
  SmokeReport,
  SmokeRunOptions,
} from "./types.js";

export interface LiveMatrixOptions extends SmokeRunOptions {
  /** Write full JSON report to this path. */
  matrixOutput?: string;
  spawnTimeoutMs?: number;
  spawnPollMs?: number;
  /** Run offline + live hook checks before matrix spawns. */
  preamble?: boolean;
}

export interface LiveMatrixReport extends SmokeReport {
  matrix: true;
  spawn_timeout_ms: number;
  output_file: string | null;
}

export async function runLiveSmokeMatrix(
  paths: HungryPaths = resolveHungryPaths(),
  options: LiveMatrixOptions = {},
): Promise<LiveMatrixReport> {
  const harnesses = options.harnesses ?? ([...HARNESS_IDS] as HarnessId[]);
  const backends = options.backends ?? ["hooks_only", "rex"];

  const checks = options.preamble !== false;

  let report: SmokeReport;

  const {
    matrixOutput: _out,
    preamble: _pre,
    ...spawnOpts
  } = options;

  if (checks) {
    const offline = await runSmoke(paths, {
      harnesses,
      backends,
      live: true,
      liveSpawn: false,
      parentLeaseId: options.parentLeaseId,
      strict: false,
    });
    const matrix = await runSmoke(paths, {
      ...spawnOpts,
      harnesses,
      backends,
      live: true,
      liveSpawn: true,
      validateSpawn: true,
      spawnTimeoutMs: options.spawnTimeoutMs,
      spawnPollMs: options.spawnPollMs,
      strict: options.strict,
    });
    report = {
      ok: offline.ok && matrix.ok,
      mode: "live_spawn",
      harnesses,
      backends_tested: backends,
      checks: [...offline.checks, ...matrix.checks],
      child_sessions: (() => {
        const merged = [
          ...(offline.child_sessions ?? []),
          ...(matrix.child_sessions ?? []),
        ];
        return merged.length ? merged : undefined;
      })(),
      agent_feedback: `${offline.agent_feedback}\n\n### Spawn matrix\n\n${matrix.agent_feedback}`,
    };
  } else {
    report = await runSmoke(paths, {
      ...spawnOpts,
      harnesses,
      backends,
      live: true,
      liveSpawn: true,
      validateSpawn: true,
      spawnTimeoutMs: options.spawnTimeoutMs,
      spawnPollMs: options.spawnPollMs,
    });
  }

  const full: LiveMatrixReport = {
    ...report,
    child_sessions: report.child_sessions?.length
      ? report.child_sessions
      : undefined,
    matrix: true,
    spawn_timeout_ms: options.spawnTimeoutMs ?? 180_000,
    output_file: options.matrixOutput ?? null,
  };

  if (options.matrixOutput) {
    writeFileSync(options.matrixOutput, JSON.stringify(full, null, 2) + "\n", "utf8");
  }

  return full;
}