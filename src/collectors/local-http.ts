import { AccountSpec } from "../types.js";
import type { CollectorRunResult } from "./types.js";

interface OpenAIModelsResponse {
  data?: Array<{ id?: string }>;
}

export async function collectLocalHttpHealth(
  account: AccountSpec,
): Promise<CollectorRunResult> {
  const start = Date.now();
  const baseUrl =
    account.collector_options.base_url ?? "http://127.0.0.1:11435";
  // Accept both a provider root (http://host:2222) and an OpenAI-compatible
  // full base (http://host:2222/v1) without doubling the /v1 segment.
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const modelsUrl = normalizedBase.endsWith("/v1")
    ? `${normalizedBase}/models`
    : `${normalizedBase}/v1/models`;
  const apiKey = account.collector_options.api_key;
  const timeoutMs = account.collector_options.timeout_ms ?? 3500;

  try {
    const res = await fetch(modelsUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latency = Date.now() - start;

    if (!res.ok) {
      return {
        account_id: account.id,
        ok: false,
        status: "unreachable",
        latency_ms: latency,
        error_msg: `${modelsUrl} returned HTTP ${res.status}${res.status === 401 || res.status === 403 ? " (server requires an API key; re-run login with --api-key or fix the opencode config)" : ""}`,
        readings: [
          {
            window_id: "__health__",
            status: "unreachable",
            utilization: 0,
            resets_at_ms: null,
            error_msg: `HTTP ${res.status}`,
          },
        ],
      };
    }

    const body = (await res.json()) as OpenAIModelsResponse;
    const modelIds = (body.data ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === "string");

    return {
      account_id: account.id,
      ok: true,
      status: "ok",
      latency_ms: latency,
      error_msg: null,
      readings: [
        {
          window_id: "__health__",
          status: "ok",
          utilization: 0,
          resets_at_ms: null,
        },
      ],
      debug_payload: {
        endpoint: modelsUrl,
        available_models: modelIds,
      },
    };
  } catch (err) {
    const latency = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      account_id: account.id,
      ok: false,
      status: "unreachable",
      latency_ms: latency,
      error_msg: `Cannot reach local inference server at ${modelsUrl}: ${msg}`,
      readings: [
        {
          window_id: "__health__",
          status: "unreachable",
          utilization: 0,
          resets_at_ms: null,
          error_msg: msg,
        },
      ],
    };
  }
}
