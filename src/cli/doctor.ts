import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter } from "node:path";
import { loadConfig } from "../config/schema.js";
import {
  HungryPaths,
  normalizePathForComparison,
  resolveHungryPaths,
} from "../paths.js";
import { resolveUpstreamBinary } from "../shims/resolve-binary.js";
import { FsStateStore } from "../state/fs-store.js";
import { anyAccountTagged, formatScopeWarning } from "../project/scope.js";
import { resolveProjectScope } from "../project/resolve.js";
import { HARNESS_BINARY_NAMES, HARNESS_IDS } from "../types.js";

export interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

export function runDoctor(paths: HungryPaths = resolveHungryPaths()): {
  ok: boolean;
  checks: DoctorCheck[];
} {
  const checks: DoctorCheck[] = [];

  const [majorStr] = process.versions.node.split(".");
  const major = Number(majorStr);
  checks.push({
    name: "node_runtime",
    status: major >= 20 ? "pass" : "fail",
    detail: `Node v${process.versions.node} (${process.execPath})`,
  });

  let configLoaded = null;
  try {
    configLoaded = loadConfig(paths);
    checks.push({
      name: "config_file",
      status: configLoaded.accounts.length > 0 ? "pass" : "warn",
      detail: existsSync(paths.configFile)
        ? `${configLoaded.accounts.length} account(s) registered in ${paths.configFile}`
        : `No accounts registered yet — run "hungry-agents login <cli> [name]"`,
    });
  } catch (err) {
    checks.push({
      name: "config_file",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  if (configLoaded) {
    const scope = resolveProjectScope(process.cwd(), configLoaded);
    const tagged = anyAccountTagged(configLoaded.accounts);
    const warn = formatScopeWarning(scope, configLoaded.defaults, tagged);
    let detail: string;
    if (warn) {
      detail = warn;
    } else if (scope.tags.length > 0) {
      detail = `origin=${scope.origin_id ?? "n/a"} tags=[${scope.tags.join(", ")}]`;
    } else if (tagged) {
      detail =
        "Tagged accounts configured; cwd project untagged (default policy applies)";
    } else {
      detail = "No project tag filtering active";
    }
    checks.push({
      name: "project_scheduling_scope",
      status: warn ? "warn" : "pass",
      detail,
    });
  }

  try {
    const store = new FsStateStore(paths);
    store.reapDeadLeases();
    const activeCount = store.getActiveLeases().length;
    const handoffCount = store.listUnclaimedHandoffs().length;
    checks.push({
      name: "state_directory",
      status: "pass",
      detail: `${paths.stateDir} (active_leases=${activeCount}, unclaimed_handoffs=${handoffCount})`,
    });
  } catch (err) {
    checks.push({
      name: "state_directory",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  const envPathEntries = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((p) => normalizePathForComparison(p));
  const shimsNorm = normalizePathForComparison(paths.shimsDir);
  const shimIdx = envPathEntries.indexOf(shimsNorm);

  if (!existsSync(paths.shimsDir)) {
    checks.push({
      name: "shims_directory",
      status: "warn",
      detail: `${paths.shimsDir} not installed yet — run "hungry-agents install"`,
    });
  } else if (shimIdx === -1) {
    checks.push({
      name: "shims_on_path",
      status: "warn",
      detail: `${paths.shimsDir} exists, not yet active in this shell's PATH`,
    });
  } else {
    checks.push({
      name: "shims_on_path",
      status: "pass",
      detail: `${paths.shimsDir} is on PATH at index ${shimIdx}`,
    });
  }

  const configuredClis = new Set(
    configLoaded?.accounts.filter((a) => a.enabled).map((a) => a.cli) ?? [],
  );
  for (const cli of HARNESS_IDS) {
    const realBin = resolveUpstreamBinary(
      HARNESS_BINARY_NAMES[cli],
      paths.shimsDir,
    );
    if (realBin) {
      checks.push({
        name: `upstream_cli:${cli}`,
        status: "pass",
        detail: `Resolved real binary -> ${realBin}`,
      });
    } else {
      checks.push({
        name: `upstream_cli:${cli}`,
        status: configuredClis.has(cli) ? "warn" : "pass",
        detail: configuredClis.has(cli)
          ? `Account registered for "${cli}", binary not found on PATH yet`
          : `Not installed (optional)`,
      });
    }
  }

  const orcaBin = process.env.ORCA_CLI_COMMAND || "orca";
  try {
    const out = execFileSync(orcaBin, ["status", "--json"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(out) as { ok?: boolean };
    checks.push({
      name: "orca_integration",
      status: parsed.ok ? "pass" : "warn",
      detail: parsed.ok
        ? "Orca runtime reachable"
        : "Orca CLI present, runtime not ready",
    });
  } catch {
    checks.push({
      name: "orca_integration",
      status: "pass",
      detail: "Orca CLI not active in current shell (standalone mode ok)",
    });
  }

  const ok = checks.every((c) => c.status !== "fail");
  return { ok, checks };
}
