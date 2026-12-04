import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter } from "node:path";
import { loadConfig } from "../config/schema.js";
import { StateStore } from "../db/store.js";
import {
  HungryPaths,
  normalizePathForComparison,
  resolveHungryPaths,
} from "../paths.js";
import { resolveUpstreamBinary } from "../shims/resolve-binary.js";
import { HARNESS_IDS } from "../types.js";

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

  // 1. Node runtime check
  const [majorStr, minorStr] = process.versions.node.split(".");
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const nodeOk = major > 22 || (major === 22 && minor >= 5);
  checks.push({
    name: "node_runtime",
    status: nodeOk ? "pass" : "fail",
    detail: `Node v${process.versions.node} (${process.execPath})`,
  });

  // 2. Config file check
  let configLoaded = null;
  if (!existsSync(paths.configFile)) {
    checks.push({
      name: "config_file",
      status: "fail",
      detail: `Missing ${paths.configFile} — run "hungry-agents init" or "hungry-agents install"`,
    });
  } else {
    try {
      configLoaded = loadConfig(paths);
      checks.push({
        name: "config_file",
        status: "pass",
        detail: `Valid (${configLoaded.accounts.length} accounts configured in ${paths.configFile})`,
      });
    } catch (err) {
      checks.push({
        name: "config_file",
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3. SQLite WAL check
  try {
    const store = new StateStore(paths.dbFile);
    const modeRow = store.db.prepare("PRAGMA journal_mode").get() as {
      journal_mode?: string;
    };
    const activeCount = store.getActiveLeases().length;
    store.close();
    checks.push({
      name: "sqlite_state_db",
      status: "pass",
      detail: `${paths.dbFile} (journal_mode=${modeRow.journal_mode ?? "unknown"}, active_leases=${activeCount})`,
    });
  } catch (err) {
    checks.push({
      name: "sqlite_state_db",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 4. PATH shim precedence check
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
      detail: `${paths.shimsDir} exists, not yet active in this shell's PATH (open a new shell or prepend ${paths.shimsDir})`,
    });
  } else {
    checks.push({
      name: "shims_on_path",
      status: "pass",
      detail: `${paths.shimsDir} is on PATH at index ${shimIdx}`,
    });
  }

  // 5. Upstream CLI binaries check
  const configuredClis = new Set(
    configLoaded?.accounts.filter((a) => a.enabled).map((a) => a.cli) ??
      HARNESS_IDS,
  );
  for (const cli of HARNESS_IDS) {
    const realBin = resolveUpstreamBinary(cli, paths.shimsDir);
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
          ? `Configured in config.toml, binary "${cli}" not found on PATH yet`
          : `Not installed (optional)`,
      });
    }
  }

  // 6. Orca runtime & managed-account alignment check (optional)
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
