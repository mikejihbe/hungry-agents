import type { ProbeStatus } from "../types.js";

export interface DiscoveredWindowMeta {
  id: string;
  duration_hours: number;
  utilization: number;
  resets_at_ms: number | null;
  always_register?: boolean;
}

export interface CollectedWindowReading {
  window_id: string;
  status: ProbeStatus;
  utilization: number;
  resets_at_ms: number | null;
  duration_hours_hint?: number | undefined;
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
  /** Parsed Retry-After / RateLimit-Reset duration in ms when status === "rate_limited". */
  retry_after_ms?: number | null | undefined;
  /** Epoch ms until which probing this account is suppressed due to rate limiting. */
  rate_limited_until_ms?: number | null;
  extra_usage_enabled?: boolean | null;
  discovered_windows?: DiscoveredWindowMeta[];
  readings: CollectedWindowReading[];
  debug_payload?: unknown;
}
