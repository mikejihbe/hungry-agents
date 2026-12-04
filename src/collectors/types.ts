import { ProbeStatus } from "../types.js";

export interface CollectedWindowReading {
  window_id: string;
  status: ProbeStatus;
  utilization: number;
  resets_at_ms: number | null;
  raw_used?: number | null;
  raw_limit?: number | null;
  error_msg?: string | null;
}

export interface CollectorRunResult {
  account_id: string;
  ok: boolean;
  status: ProbeStatus;
  latency_ms: number;
  error_msg: string | null;
  readings: CollectedWindowReading[];
  debug_payload?: unknown;
}
