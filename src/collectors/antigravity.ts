import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HungryPaths } from "../paths.js";
import { resolveUpstreamBinary } from "../shims/resolve-binary.js";
import type { AccountSpec } from "../types.js";
import { clampFraction, missingReading, parseTimestamp, percentReading, ProbeFailure, runProbe } from "./probe.js";
import type { CollectorRunResult } from "./types.js";

interface AgyBucket {
  id: string;
  window?: string;
  remaining_fraction: number;
  reset_time: string;
}

interface AgyUsageJson {
  command?: { data?: { groups?: { name: string; buckets?: AgyBucket[] }[] } };
}

async function readAgyUsage(account: AccountSpec, paths: HungryPaths): Promise<AgyUsageJson> {
  const binary = account.collector_options.binary ?? resolveUpstreamBinary("agy", paths.shimsDir);
  if (!binary) throw new ProbeFailure("unreachable", "agy binary not found on PATH");
  try {
    const { stdout } = await promisify(execFile)(binary, ["usage", "--json"], {
      timeout: account.collector_options.timeout_ms ?? 12000,
      env: { ...process.env, ...account.env },
    });
    return JSON.parse(stdout.trim()) as AgyUsageJson;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const signedOut = /login|auth|unauthenticated|sign in/i.test(msg);
    throw new ProbeFailure(signedOut ? "auth_err" : "unreachable", msg.slice(0, 300));
  }
}

const interpret = (b: AgyBucket) => ({
  utilization: clampFraction(1 - Number(b.remaining_fraction)),
  resetsAtMs: parseTimestamp(b.reset_time),
  durationHours: b.window === "5h" ? 5 : 168,
});

/** Accounts written before agy named its buckets use these ids. */
const LEGACY_WINDOW_IDS: Record<string, string> = { "5h": "5h", "7d": "weekly", weekly: "weekly" };

export function collectAntigravityQuota(
  account: AccountSpec,
  paths: HungryPaths,
  nowMs: number = Date.now(),
): Promise<CollectorRunResult> {
  return runProbe(account, async () => {
    const usage = await readAgyUsage(account, paths);
    const groups = usage?.command?.data?.groups;
    if (!Array.isArray(groups)) {
      throw new ProbeFailure("parse_err", "agy usage --json missing command.data.groups array", {
        debug_payload: usage,
      });
    }

    const buckets = new Map(groups.flatMap((g) => g.buckets ?? []).map((b) => [b.id, b]));
    const discovered = groups.flatMap((group) =>
      (group.buckets ?? []).map((b) => {
        const { utilization, resetsAtMs, durationHours } = interpret(b);
        return {
          id: b.id,
          duration_hours: durationHours,
          utilization,
          resets_at_ms: resetsAtMs,
          always_register: group.name.toLowerCase().includes("gemini"),
        };
      }),
    );
    const mainGroup =
      groups.find((g) => g.name === (account.collector_options.bucket_group ?? "Gemini Models")) ?? groups[0];

    const windowIds = new Set([
      ...account.windows.map((w) => w.id),
      ...discovered.filter((d) => d.always_register || d.utilization > 0).map((d) => d.id),
    ]);
    const readings = [...windowIds].map((id) => {
      const legacy = LEGACY_WINDOW_IDS[id];
      const bucket =
        buckets.get(id) ?? (legacy ? mainGroup?.buckets?.find((b) => b.window === legacy) : undefined);
      if (!bucket) {
        return missingReading(
          id,
          `bucket "${id}" not found in agy usage output (available: ${[...buckets.keys()].join(", ")})`,
        );
      }
      const { utilization, resetsAtMs, durationHours } = interpret(bucket);
      return percentReading(id, utilization, resetsAtMs, durationHours);
    });
    return { readings, discovered_windows: discovered, debug_payload: { probed_at_ms: nowMs, groups } };
  });
}
