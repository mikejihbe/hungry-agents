import type { AccountSpec, ProbeStatus } from "../types.js";
import type { CollectedWindowReading, CollectorRunResult } from "./types.js";

/** What a collector learned. Whose reading it is and how long it took are added for it. */
export type ProbeReading = Pick<
  CollectorRunResult,
  "readings" | "extra_usage_enabled" | "discovered_windows" | "debug_payload"
>;

/** Thrown by a collector that got no usable reading. Any other error counts as unreachable. */
export class ProbeFailure extends Error {
  constructor(
    readonly status: Exclude<ProbeStatus, "ok">,
    message: string,
    readonly extra: Partial<CollectorRunResult> = {},
  ) {
    super(message);
  }
}

export async function runProbe(
  account: AccountSpec,
  collect: () => Promise<ProbeReading>,
): Promise<CollectorRunResult> {
  const startedAt = Date.now();
  const finish = (
    status: ProbeStatus,
    errorMsg: string | null,
    rest: Partial<CollectorRunResult>,
  ): CollectorRunResult => ({
    account_id: account.id,
    ok: status === "ok",
    status,
    latency_ms: Date.now() - startedAt,
    error_msg: errorMsg,
    readings: [],
    ...rest,
  });
  try {
    const found = await collect();
    const failed = found.readings.find((r) => r.status !== "ok");
    return finish(failed?.status ?? "ok", failed?.error_msg ?? null, found);
  } catch (err) {
    if (err instanceof ProbeFailure) return finish(err.status, err.message, err.extra);
    return finish("unreachable", err instanceof Error ? err.message : String(err), {});
  }
}

export const clampFraction = (value: number): number => Math.max(0, Math.min(1, value));

/** Epoch ms from a provider's date text, or null when it has none. */
export function parseTimestamp(raw: unknown): number | null {
  const ms = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  return ms > 0 ? ms : null;
}

export function percentReading(
  windowId: string,
  utilization: number,
  resetsAtMs: number | null,
  durationHours?: number,
): CollectedWindowReading {
  return {
    window_id: windowId,
    status: "ok",
    utilization,
    resets_at_ms: resetsAtMs,
    duration_hours_hint: durationHours,
    raw_used: Number((utilization * 100).toFixed(2)),
    raw_limit: 100,
  };
}

export function missingReading(windowId: string, errorMsg: string): CollectedWindowReading {
  return { window_id: windowId, status: "parse_err", utilization: 0, resets_at_ms: null, error_msg: errorMsg };
}
