import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { HungryPaths } from "../paths.js";
import { resolveUpstreamBinary } from "../shims/resolve-binary.js";
import { AccountSpec, ProbeStatus } from "../types.js";
import type {
  CollectedWindowReading,
  CollectorRunResult,
  DiscoveredWindowMeta,
} from "./types.js";

const execFileAsync = promisify(execFile);

interface AgyBucket {
  id: string;
  name?: string;
  window?: string;
  remaining_fraction: number;
  reset_time: string;
}

interface AgyGroup {
  name: string;
  buckets: AgyBucket[];
}

interface AgyUsageJson {
  status?: string;
  command?: {
    data?: {
      groups?: AgyGroup[];
    };
  };
}

export async function collectAntigravityQuota(
  account: AccountSpec,
  paths: HungryPaths,
  nowMs: number = Date.now(),
): Promise<CollectorRunResult> {
  const start = Date.now();
  const binary =
    account.collector_options.binary ??
    resolveUpstreamBinary("agy", paths.shimsDir);

  if (!binary) {
    return {
      account_id: account.id,
      ok: false,
      status: "unreachable",
      latency_ms: Date.now() - start,
      error_msg: "agy binary not found on PATH",
      readings: [],
    };
  }

  const timeoutMs = account.collector_options.timeout_ms ?? 12000;
  try {
    const { stdout } = await execFileAsync(binary, ["usage", "--json"], {
      timeout: timeoutMs,
      env: {
        ...process.env,
        ...account.env,
      },
    });

    const latency = Date.now() - start;
    const parsed = JSON.parse(stdout.trim()) as AgyUsageJson;
    const groups = parsed?.command?.data?.groups;
    if (!Array.isArray(groups)) {
      return {
        account_id: account.id,
        ok: false,
        status: "parse_err",
        latency_ms: latency,
        error_msg: "agy usage --json missing command.data.groups array",
        readings: [],
        debug_payload: parsed,
      };
    }

    const bucketById = new Map<string, { group: string; bucket: AgyBucket }>();
    const discovered: DiscoveredWindowMeta[] = [];

    for (const grp of groups) {
      const isPrimaryGeminiGroup = grp.name.toLowerCase().includes("gemini");
      for (const b of grp.buckets ?? []) {
        bucketById.set(b.id, { group: grp.name, bucket: b });
        const rem = Number(b.remaining_fraction);
        const util = Math.max(0, Math.min(1, 1 - rem));
        const parsedReset = Date.parse(b.reset_time);
        const resetsAtMs =
          Number.isNaN(parsedReset) || parsedReset <= 0 ? null : parsedReset;
        const durationHours = b.window === "5h" ? 5 : 168;
        discovered.push({
          id: b.id,
          duration_hours: durationHours,
          utilization: util,
          resets_at_ms: resetsAtMs,
          always_register: isPrimaryGeminiGroup,
        });
      }
    }

    const targetGroup =
      account.collector_options.bucket_group ?? "Gemini Models";
    const groupObj = groups.find((g) => g.name === targetGroup) ?? groups[0];

    const winIdsToRead = new Set<string>([
      ...account.windows.map((w) => w.id),
      ...discovered.filter((d) => d.always_register || d.utilization > 0).map((d) => d.id),
    ]);

    const readings: CollectedWindowReading[] = [];
    for (const wid of winIdsToRead) {
      let matched = bucketById.get(wid)?.bucket;
      if (!matched && groupObj) {
        if (wid === "5h") {
          matched = groupObj.buckets.find((b) => b.window === "5h");
        } else if (wid === "7d" || wid === "weekly") {
          matched = groupObj.buckets.find((b) => b.window === "weekly");
        }
      }

      if (!matched) {
        readings.push({
          window_id: wid,
          status: "parse_err",
          utilization: 0,
          resets_at_ms: null,
          error_msg: `bucket "${wid}" not found in agy usage output (available: ${[...bucketById.keys()].join(", ")})`,
        });
        continue;
      }

      const rem = Number(matched.remaining_fraction);
      const util = Math.max(0, Math.min(1, 1 - rem));
      const parsedReset = Date.parse(matched.reset_time);
      const resetsAtMs =
        Number.isNaN(parsedReset) || parsedReset <= 0 ? null : parsedReset;
      const durationHours = matched.window === "5h" ? 5 : 168;

      readings.push({
        window_id: wid,
        status: "ok",
        utilization: util,
        resets_at_ms: resetsAtMs,
        duration_hours_hint: durationHours,
        raw_used: Number((util * 100).toFixed(2)),
        raw_limit: 100,
      });
    }

    const allOk = readings.every((r) => r.status === "ok");
    const firstErr = readings.find((r) => r.status !== "ok");
    return {
      account_id: account.id,
      ok: allOk,
      status: (allOk ? "ok" : firstErr?.status ?? "parse_err") as ProbeStatus,
      latency_ms: latency,
      error_msg: firstErr?.error_msg ?? null,
      discovered_windows: discovered,
      readings,
      debug_payload: {
        probed_at_ms: nowMs,
        groups: groups.map((g) => ({ name: g.name, buckets: g.buckets })),
      },
    };
  } catch (err) {
    const latency = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    const isAuth = /login|auth|unauthenticated|sign in/i.test(msg);
    return {
      account_id: account.id,
      ok: false,
      status: isAuth ? "auth_err" : "unreachable",
      latency_ms: latency,
      error_msg: msg.slice(0, 300),
      readings: [],
    };
  }
}
