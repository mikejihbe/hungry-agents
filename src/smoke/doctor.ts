import { existsSync } from "node:fs";
import { loadConfig } from "../config/schema.js";
import { mcpWarnings } from "../mcp/inspect.js";
import { type HungryPaths, oldShimsDir, resolveHungryPaths } from "../paths.js";
import { SHELL_KEY_VARS, unsignedEnv } from "../harness/account-home.js";
import { findBinary } from "../harness/find-binary.js";
import { FsStateStore } from "../state/fs-store.js";
import { anyAccountTagged, formatScopeWarning } from "../project/scope.js";
import { resolveProjectScope } from "../project/resolve.js";
import { HARNESS_BINARY_NAMES, HARNESS_IDS, type AccountSpec, type HungryConfig } from "../types.js";

interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

function checkProjectScope(config: HungryConfig): Omit<DoctorCheck, "name"> {
  const scope = resolveProjectScope(process.cwd(), config);
  const tagged = anyAccountTagged(config.accounts);
  const warning = formatScopeWarning(scope, config.defaults, tagged);
  if (warning) return { status: "warn", detail: warning };
  if (scope.tags.length > 0) {
    return { status: "pass", detail: `origin=${scope.origin_id ?? "n/a"} tags=[${scope.tags.join(", ")}]` };
  }
  return {
    status: "pass",
    detail: tagged
      ? "Tagged accounts configured; cwd project untagged (default policy applies)"
      : "No project tag filtering active",
  };
}

/** One warning for each key in the user's shell that accounts without their own would pick up. */
function shellKeyWarnings(accounts: AccountSpec[]): string[] {
  const env = unsignedEnv();
  const reached = new Map<string, string[]>();
  for (const account of accounts.filter((a) => a.enabled)) {
    for (const name of SHELL_KEY_VARS[account.cli]) {
      if (env[name] && !(name in account.env)) reached.set(name, [...(reached.get(name) ?? []), account.id]);
    }
  }
  return [...reached].map(
    ([name, ids]) =>
      `${name} is set in this shell and reaches ${ids.join(", ")}, where it can override an account's own sign-in; unset it, or set it in that account's env`,
  );
}

export function runDoctor(paths: HungryPaths = resolveHungryPaths()): { ok: boolean; checks: DoctorCheck[] } {
  const checks: DoctorCheck[] = [];
  const add = (name: string, status: DoctorCheck["status"], detail: string) => checks.push({ name, status, detail });
  /** Reports a check that throws as failed, so that the others still run. */
  const attempt = (name: string, run: () => void) => {
    try {
      run();
    } catch (err) {
      add(name, "fail", err instanceof Error ? err.message : String(err));
    }
  };

  const { node } = process.versions;
  add("node_runtime", Number(node.split(".")[0]) >= 20 ? "pass" : "fail", `Node v${node} (${process.execPath})`);

  let config: HungryConfig | undefined;
  attempt("config_file", () => {
    config = loadConfig(paths);
    const count = config.accounts.length;
    add(
      "config_file",
      count > 0 ? "pass" : "warn",
      existsSync(paths.configFile)
        ? `${count} account(s) registered in ${paths.configFile}`
        : `No accounts registered yet — run "hungry-agents login <cli> [name]"`,
    );
  });
  if (config) checks.push({ name: "project_scheduling_scope", ...checkProjectScope(config) });

  attempt("state_directory", () => {
    const store = new FsStateStore(paths);
    store.reapDeadLeases();
    const active = store.getActiveLeases().length;
    const handoffs = store.listUnclaimedHandoffs().length;
    add("state_directory", "pass", `${paths.stateDir} (active_leases=${active}, unclaimed_handoffs=${handoffs})`);
  });

  const accounts = config?.accounts;
  if (accounts) {
    attempt("mcp_servers", () => {
      const warnings = mcpWarnings(accounts, paths);
      if (warnings.length === 0) add("mcp_servers", "pass", "No shadowed or unshared MCP servers");
      for (const warning of warnings) add("mcp_servers", "warn", warning);
    });
  }
  if (accounts) {
    attempt("shell_keys", () => {
      const warnings = shellKeyWarnings(accounts);
      if (warnings.length === 0) add("shell_keys", "pass", "No sign-in keys in this shell reach an account");
      for (const warning of warnings) add("shell_keys", "warn", warning);
    });
  }
  const shims = oldShimsDir(paths);
  if (existsSync(shims)) {
    add("old_shims", "warn", `${shims} is from an older version and breaks "claude" and the other CLIs; run "hungry-agents install" to remove it`);
  }

  for (const cli of HARNESS_IDS) {
    const name = `upstream_cli:${cli}`;
    const binary = findBinary(HARNESS_BINARY_NAMES[cli]);
    if (binary) add(name, "pass", `Resolved real binary -> ${binary}`);
    else if (accounts?.some((a) => a.enabled && a.cli === cli)) {
      add(name, "warn", `Account registered for "${cli}", binary not found on PATH yet`);
    } else add(name, "pass", "Not installed (optional)");
  }
  return { ok: checks.every((c) => c.status !== "fail"), checks };
}
