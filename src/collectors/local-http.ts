import type { AccountSpec } from "../types.js";
import { ProbeFailure, runProbe } from "./probe.js";
import type { CollectorRunResult } from "./types.js";

/** Checks that a local inference server answers. It has no quota, only a health reading. */
export function collectLocalHttpHealth(account: AccountSpec): Promise<CollectorRunResult> {
  const { base_url, api_key: apiKey, timeout_ms } = account.collector_options;
  // Accept both a provider root and an OpenAI-compatible base ending in /v1.
  const root = (base_url ?? "http://127.0.0.1:11435").replace(/\/+$/, "").replace(/\/v1$/, "");
  const url = `${root}/v1/models`;
  const health = { window_id: "__health__", utilization: 0, resets_at_ms: null };
  const unreachable = (message: string, reason: string) =>
    new ProbeFailure("unreachable", message, {
      readings: [{ ...health, status: "unreachable", error_msg: reason }],
    });

  return runProbe(account, async () => {
    let body: { data?: { id?: string }[] };
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        signal: AbortSignal.timeout(timeout_ms ?? 3500),
      });
      if (!res.ok) {
        const hint =
          res.status === 401 || res.status === 403
            ? " (server requires an API key; re-run login with --api-key or fix the opencode config)"
            : "";
        throw unreachable(`${url} returned HTTP ${res.status}${hint}`, `HTTP ${res.status}`);
      }
      body = (await res.json()) as typeof body;
    } catch (err) {
      if (err instanceof ProbeFailure) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      throw unreachable(`Cannot reach local inference server at ${url}: ${reason}`, reason);
    }
    return {
      readings: [{ ...health, status: "ok" }],
      debug_payload: {
        endpoint: url,
        available_models: (body.data ?? []).map((m) => m.id).filter((id) => typeof id === "string"),
      },
    };
  });
}
