import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HookReceipt } from "../hooks/receipts.js";
import { HungryPaths } from "../paths.js";
import { resolveUpstreamBinary } from "../shims/resolve-binary.js";
import { HARNESS_BINARY_NAMES, HarnessId } from "../types.js";
import { SmokeCheck } from "./types.js";

/** What one matrix run saw of a harness, kept so the next run can compare. */
export interface HarnessObservation {
  at: string;
  harness: HarnessId;
  backend: string;
  version: string;
  events: Record<
    string,
    { count: number; payload_keys: string[]; reply_keys: string[]; tools: string[] }
  >;
  /** Check name to severity: each is an assumption we make about the harness. */
  assumptions: Record<string, string>;
  permission_refusals: number;
}

export function harnessVersion(harness: HarnessId, paths: HungryPaths): string {
  const name = HARNESS_BINARY_NAMES[harness];
  const bin = resolveUpstreamBinary(name, paths.shimsDir) ?? name;
  try {
    return execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 20_000 })
      .trim()
      .split("\n")[0] ?? "unknown";
  } catch {
    return "unknown";
  }
}

const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])].sort();

export function observe(input: {
  harness: HarnessId;
  backend: string;
  version: string;
  receipts: HookReceipt[];
  checks: SmokeCheck[];
  output: string;
}): HarnessObservation {
  const events: HarnessObservation["events"] = {};
  for (const r of input.receipts) {
    const e = (events[r.event] ??= { count: 0, payload_keys: [], reply_keys: [], tools: [] });
    e.count += 1;
    e.payload_keys = union(e.payload_keys, r.payload_keys);
    e.reply_keys = union(e.reply_keys, r.reply_keys);
    if (r.tool) e.tools = union(e.tools, [r.tool]);
  }
  return {
    at: new Date().toISOString(),
    harness: input.harness,
    backend: input.backend,
    version: input.version,
    events,
    assumptions: Object.fromEntries(
      input.checks.map((c) => [c.id.split(":").pop()!, c.severity]),
    ),
    permission_refusals: (input.output.match(/permission (required|denied)/gi) ?? []).length,
  };
}

/** What changed since the previous run of this harness and backend. */
export function describeDrift(
  before: HarnessObservation,
  now: HarnessObservation,
): string[] {
  const out: string[] = [];
  const diff = (label: string, a: string[], b: string[]): void => {
    const added = b.filter((x) => !a.includes(x));
    const gone = a.filter((x) => !b.includes(x));
    if (added.length || gone.length) {
      out.push(
        `${label}:${added.length ? ` +${added.join(",")}` : ""}${gone.length ? ` -${gone.join(",")}` : ""}`,
      );
    }
  };
  if (before.version !== now.version) {
    out.push(`version: ${before.version} -> ${now.version}`);
  }
  diff("events", Object.keys(before.events), Object.keys(now.events));
  for (const [name, event] of Object.entries(now.events)) {
    const old = before.events[name];
    if (old) diff(`${name} payload`, old.payload_keys, event.payload_keys);
  }
  for (const [name, severity] of Object.entries(now.assumptions)) {
    const old = before.assumptions[name];
    if (old && old !== severity) out.push(`${name}: ${old} -> ${severity}`);
  }
  return out;
}

export function historyFile(paths: HungryPaths, harness: HarnessId): string {
  return join(paths.stateDir, "smoke-history", `${harness}.jsonl`);
}

/** Appends the observation and reports how it differs from the last one. */
export function recordObservation(
  paths: HungryPaths,
  now: HarnessObservation,
): SmokeCheck {
  const file = historyFile(paths, now.harness);
  let before: HarnessObservation | undefined;
  try {
    before = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as HarnessObservation)
      .filter((o) => o.backend === now.backend)
      .pop();
  } catch {
    before = undefined;
  }
  mkdirSync(join(file, ".."), { recursive: true });
  appendFileSync(file, JSON.stringify(now) + "\n");
  const drift = before ? describeDrift(before, now) : [];
  return {
    id: `matrix:${now.harness}:${now.backend}:drift`,
    harness: now.harness,
    backend: now.backend,
    severity: drift.length ? "warn" : "pass",
    detail: !before
      ? `First record of ${now.version} in ${file}`
      : drift.length
        ? `Since ${before.at}: ${drift.join("; ")}`
        : `No change since ${before.at} (${now.version})`,
    evidence: { observation: now },
  };
}
