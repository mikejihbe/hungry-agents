import { SMOKE_DRAIN_ENV } from "../hooks/canary.js";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { CANARY_ENV } from "../hooks/canary.js";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createEmptyConfig, loadConfig } from "../config/schema.js";
import { HungryPaths, resolveHungryPaths, toSafeFileSlug } from "../paths.js";
import {
  listTerminalBackends,
  resolveSpawnTerminalBackend,
} from "../orchestration/terminal-backends/registry.js";
import { runSpawn } from "../orchestration/spawn.js";
import {
  AccountSpec,
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  HarnessId,
} from "../types.js";
import { runDoctor, DoctorCheck } from "../cli/doctor.js";
import {
  HUNGRY_AGY_HOOK_SET_ID,
  resolveAgyHooksJsonPath,
  resolveAgyMcpConfigPath,
} from "../shims/agy-hooks.js";
import {
  harnessArtifactPaths,
  resolveDistBundlePaths,
} from "../shims/harness-artifacts.js";
import { prepareSessionLaunchConfig } from "../shims/profile-setup.js";
import { resolveUpstreamBinary } from "../shims/resolve-binary.js";
import { FsStateStore } from "../state/fs-store.js";
import { HookHarness } from "../hooks/adapters.js";
import {
  buildMatrixSpawnPrompt,
  buildHandoffSpawnPrompt, validateHandoff, validatePostSpawn,
} from "./post-spawn-validate.js";
import { ChildIntrospectionBundle } from "./child-introspect.js";
import { SmokeCheck, SmokeReport, SmokeRunOptions } from "./types.js";
import { checkMcpRendering, startMcpProbe } from "./mcp.js";

const HOOK_HARNESSES: HookHarness[] = ["claude", "grok", "agy", "opencode"];
const DEFAULT_BACKENDS = ["hooks_only", "rex", "internal"] as const;

function push(checks: SmokeCheck[], check: SmokeCheck): void {
  checks.push(check);
}

function doctorToSmoke(c: DoctorCheck): SmokeCheck {
  return {
    id: `doctor:${c.name}`,
    severity: c.status === "pass" ? "pass" : c.status === "warn" ? "warn" : "fail",
    detail: c.detail,
  };
}

function skillLinkCheck(home = homedir()): SmokeCheck {
  const link = join(home, ".agents", "skills", "hungry-agents");
  try {
    if (!existsSync(link)) {
      return {
        id: "global:skill_link",
        severity: "warn",
        detail: `Missing ${link}`,
        hint: 'Run `hungry-agents install` (skill renamed from orchestration; distinct from Orca\'s skill).',
      };
    }
    const st = lstatSync(link);
    if (st.isSymbolicLink()) {
      return {
        id: "global:skill_link",
        severity: "pass",
        detail: `Linked ${link}`,
      };
    }
    return {
      id: "global:skill_link",
      severity: "pass",
      detail: `${link} exists (directory; not a symlink)`,
    };
  } catch (err) {
    return {
      id: "global:skill_link",
      severity: "warn",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function configReadableCheck(paths: HungryPaths): SmokeCheck {
  try {
    readFileSync(paths.configFile, "utf8");
    return {
      id: "global:config_readable",
      severity: "pass",
      detail: paths.configFile,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      id: "global:config_readable",
      severity: code === "ENOENT" ? "warn" : "fail",
      detail: err instanceof Error ? err.message : String(err),
      hint:
        code === "EPERM"
          ? "agy sandbox blocks ~/.config — run smoke from an unsandboxed shell."
          : 'Run `hungry-agents login <cli>` to create config.',
      evidence: { path: paths.configFile, code },
    };
  }
}

function harnessAccountCheck(
  harness: HarnessId,
  accounts: { cli: HarnessId; id: string; enabled: boolean }[],
): SmokeCheck {
  const hits = accounts.filter((a) => a.enabled && a.cli === harness);
  if (hits.length > 0) {
    return {
      id: `${harness}:account`,
      harness,
      severity: "pass",
      detail: hits.map((a) => a.id).join(", "),
    };
  }
  return {
    id: `${harness}:account`,
    harness,
    severity: "skip",
    detail: "No enabled account — skipping harness-specific probes",
    hint: `hungry-agents login ${harness} <name>`,
  };
}

/** OpenCode 2 loads only `.js`/`.ts` files with a default `{ id, setup }`. */
export async function openCodePluginCheck(stub: string): Promise<SmokeCheck> {
  const base = { id: "opencode:artifacts:plugin_stub", harness: "opencode" as const };
  const hint = "Run `npm run build` and `hungry-agents install`.";
  try {
    const plugin = (await import(pathToFileURL(stub).href)).default;
    const loadable =
      /\.(js|ts)$/.test(stub) &&
      typeof plugin?.id === "string" &&
      typeof plugin?.setup === "function";
    return loadable
      ? { ...base, severity: "pass", detail: stub }
      : { ...base, severity: "fail", detail: `OpenCode cannot load ${stub}`, hint };
  } catch (err) {
    return { ...base, severity: "fail", detail: `${stub}: ${err}`, hint };
  }
}

async function harnessArtifactsCheck(
  harness: HarnessId,
  paths: HungryPaths,
  accountReady: boolean,
): Promise<SmokeCheck[]> {
  if (!accountReady) return [];
  const artifacts = harnessArtifactPaths(paths);
  const out: SmokeCheck[] = [];
  switch (harness) {
    case "claude": {
      const hooks = join(artifacts.claudePluginDir, "hooks", "hooks.json");
      const mcp = join(artifacts.claudePluginDir, ".mcp.json");
      out.push({
        id: "claude:artifacts:hooks",
        harness,
        severity: existsSync(hooks) ? "pass" : "fail",
        detail: hooks,
      });
      out.push({
        id: "claude:artifacts:mcp",
        harness,
        severity: existsSync(mcp) ? "pass" : "warn",
        detail: mcp,
      });
      break;
    }
    case "agy": {
      out.push({
        id: "agy:artifacts:session_settings",
        harness,
        severity: existsSync(artifacts.agySettingsFile) ? "pass" : "warn",
        detail: artifacts.agySettingsFile,
      });
      break;
    }
    case "opencode": {
      out.push(await openCodePluginCheck(artifacts.opencodePluginStub));
      break;
    }
    default:
      break;
  }
  return out;
}

function agyProfileIntegrationCheck(
  harness: HarnessId,
): SmokeCheck[] {
  if (harness !== "agy") return [];
  // Read-only: a session launch installs these; a smoke check must not.
  const env: NodeJS.ProcessEnv = { ...process.env };
  const hooksPath = resolveAgyHooksJsonPath(env);
  const mcpPath = resolveAgyMcpConfigPath(env);
  let hookSetOk = false;
  try {
    const root = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<
      string,
      unknown
    >;
    hookSetOk = Boolean(root[HUNGRY_AGY_HOOK_SET_ID]);
  } catch {
    hookSetOk = false;
  }
  let mcpOk = false;
  try {
    const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as Record<
      string,
      unknown
    >;
    mcpOk = Boolean(
      (mcp.mcpServers as Record<string, unknown> | undefined)?.[
        "hungry-agents"
      ],
    );
  } catch {
    mcpOk = false;
  }
  return [
    {
      id: "agy:profile:hooks_json",
      harness: "agy",
      severity: hookSetOk ? "pass" : "fail",
      detail: hooksPath,
      hint: "Launch agy via shim once to refresh profile hooks.",
    },
    {
      id: "agy:profile:mcp_config",
      harness: "agy",
      severity: mcpOk ? "pass" : "fail",
      detail: mcpPath,
      hint: "agy loads MCP from ~/.gemini/config/mcp_config.json (agy ignores GEMINI_CONFIG_DIR).",
    },
  ];
}

function runHookSubprocessSmoke(
  harness: HookHarness,
  paths: HungryPaths,
  leaseId: string,
  account: ReturnType<typeof loadConfig>["accounts"][0],
): SmokeCheck {
  const bundles = resolveDistBundlePaths();
  const store = new FsStateStore(paths);
  const lease = store.getLease(leaseId);
  if (!lease) {
    return {
      id: `${harness}:hook:session_start`,
      harness,
      severity: "skip",
      detail: `Lease ${leaseId} not found in state`,
    };
  }
  const modelSpec = account.models[lease.tier] ?? account.models.medium;
  if (!modelSpec) {
    return {
      id: `${harness}:hook:session_start`,
      harness,
      severity: "skip",
      detail: `No model spec for tier ${lease.tier}`,
    };
  }
  const { env } = prepareSessionLaunchConfig({
    account,
    modelSpec,
    lease,
    handoffFilePath: store.handoffFilePath(leaseId),
    userArgv: [],
    paths,
    bundles,
  });
  try {
    const stdout = execFileSync(
      bundles.nodeExecPath,
      [bundles.hookMjs, "--harness", harness, "--event", "SessionStart"],
      {
        env: { ...env, HUNGRY_AGENTS_LEASE_ID: leaseId },
        encoding: "utf8",
        input: "{}",
        timeout: 15_000,
      },
    );
    const hasNotice =
      stdout.includes("Quota-managed") ||
      stdout.includes("injectSteps") ||
      stdout.includes("additionalContext") ||
      stdout.includes('"allow":true') ||
      stdout.trim() === "{}";
    return {
      id: `${harness}:hook:session_start`,
      harness,
      severity: hasNotice ? "pass" : "warn",
      detail: `hook exited; stdout ${stdout.trim().slice(0, 120)}`,
      evidence: { stdout_len: stdout.length },
    };
  } catch (err) {
    return {
      id: `${harness}:hook:session_start`,
      harness,
      severity: "fail",
      detail: err instanceof Error ? err.message : String(err),
      hint: "Verify hook.mjs path and account profile env (GEMINI_CONFIG_DIR / CLAUDE_CONFIG_DIR / GROK_HOME).",
    };
  }
}

function backendChecks(
  paths: HungryPaths,
  backends: string[],
  live: boolean,
): SmokeCheck[] {
  const out: SmokeCheck[] = [];
  const listed = listTerminalBackends(paths);
  for (const id of backends) {
    const row = listed.find((b) => b.id === id);
    if (!row) {
      push(out, {
        id: `backend:${id}:registered`,
        backend: id,
        severity: "fail",
        detail: "Unknown backend id",
      });
      continue;
    }
    push(out, {
      id: `backend:${id}:available`,
      backend: id,
      severity: row.available ? "pass" : live ? "warn" : "skip",
      detail: row.available
        ? row.label
        : `${row.label} not available in this environment`,
      hint:
        id === "rex"
          ? "Install Rex and ensure `rex ls` works outside agy sandbox, or use hooks_only."
          : id === "internal"
            ? "Requires supervisor / PTY stack."
            : undefined,
    });
    if (live && id === "rex") {
      try {
        const resolved = resolveSpawnTerminalBackend(paths, id, process.env);
        push(out, {
          id: `backend:${id}:resolve`,
          backend: id,
          severity: resolved === id ? "pass" : "warn",
          detail: `resolveSpawnTerminalBackend → ${resolved}`,
        });
      } catch (err) {
        push(out, {
          id: `backend:${id}:resolve`,
          backend: id,
          severity: "fail",
          detail: err instanceof Error ? err.message : String(err),
          hint: "Pass --terminal-backend hooks_only or run unsandboxed.",
        });
      }
    }
  }
  return out;
}

async function liveSpawnChecks(
  paths: HungryPaths,
  harnesses: HarnessId[],
  backends: string[],
  parentLeaseId: string,
  tier: string,
  opts: {
    validateSpawn?: boolean;
    spawnTimeoutMs?: number;
    spawnPollMs?: number;
    childQuotaProbe?: boolean;
  } = {},
): Promise<SmokeCheck[]> {
  const out: SmokeCheck[] = [];
  let config = createEmptyConfig();
  try {
    config = loadConfig(paths);
  } catch {
    // Already reported via configReadableCheck / doctor:config_file (e.g. sandbox EPERM).
  }
  let store: FsStateStore | null = null;
  try {
    store = new FsStateStore(paths);
  } catch {
    // Already reported via doctor:state_directory (e.g. sandbox EPERM).
  }
  if (!store?.getLease(parentLeaseId)) {
    return [
      {
        id: "live_spawn:parent_lease",
        severity: "fail",
        detail: `Parent lease ${parentLeaseId} not in state`,
        hint: "Run smoke from a leased shim session (HUNGRY_AGENTS_LEASE_ID set).",
      },
    ];
  }

  const prevLease = process.env.HUNGRY_AGENTS_LEASE_ID;
  process.env.HUNGRY_AGENTS_LEASE_ID = parentLeaseId;

  try {
    for (const harness of harnesses) {
      const account = config.accounts.find((a) => a.enabled && a.cli === harness);
      if (!account) {
        // Cursor is not a required target; a silent skip elsewhere reads as covered.
        push(out, {
          id: `live_spawn:${harness}:skip`,
          harness,
          severity: harness === "cursor" ? "skip" : "warn",
          detail: "No account, so this harness was not tested",
          hint: `hungry-agents login ${harness} <name>`,
        });
        continue;
      }
      const bin = resolveUpstreamBinary(
        HARNESS_BINARY_NAMES[harness],
        paths.shimsDir,
      );
      if (!bin && harness !== "opencode") {
        push(out, {
          id: `live_spawn:${harness}:binary`,
          harness,
          severity: "warn",
          detail: "Upstream binary not on PATH",
        });
      }

      for (const backend of backends) {
        const listed = listTerminalBackends(paths).find((b) => b.id === backend);
        if (backend !== "hooks_only" && listed && !listed.available) {
          push(out, {
            id: `live_spawn:${harness}:${backend}`,
            harness,
            backend,
            severity: "skip",
            detail: "Backend unavailable",
          });
          continue;
        }
        if (backend === "internal") {
          push(out, {
            id: `live_spawn:${harness}:${backend}`,
            harness,
            backend,
            severity: "skip",
            detail: "Skipped in smoke matrix (use manual internal spawn test)",
            hint: "internal requires supervisor; test with explicit spawn --terminal-backend internal",
          });
          continue;
        }

        const canary = randomBytes(3).toString("hex");
        const prevCanary = process.env[CANARY_ENV];
        // Cursor gets no shared servers, so there is nothing to look for.
        const mcp = opts.validateSpawn && harness !== "cursor" ? startMcpProbe(paths) : null;
        try {
          if (opts.validateSpawn) process.env[CANARY_ENV] = canary;
          const res = await runSpawn(
            {
              tier: tier as "medium",
              cli: harness,
              prompt: buildMatrixSpawnPrompt(harness, backend),
              parent_lease_id: parentLeaseId,
              terminal_backend: backend,
              detach: true,
            },
            paths,
          );
          push(out, {
            id: `live_spawn:${harness}:${backend}`,
            harness,
            backend,
            severity: res.ok ? "pass" : "fail",
            detail: res.ok
              ? `child_lease=${res.child_lease_id?.slice(0, 8)}… backend=${res.terminal_backend}`
              : `spawn failed backend=${res.terminal_backend}`,
            evidence: {
              child_lease_id: res.child_lease_id,
              spawn_id: res.spawn_id,
              terminal_backend: res.terminal_backend,
            },
          });
          if (opts.validateSpawn) {
            const validated = await validatePostSpawn(paths, {
              harness,
              backend,
              parentLeaseId,
              spawn: res,
              timeoutMs: opts.spawnTimeoutMs,
              pollMs: opts.spawnPollMs,
              childQuotaProbe: opts.childQuotaProbe,
              canary,
            });
            for (const c of validated) {
              push(out, c);
            }
            if (mcp && res.ok) push(out, await mcp.check(harness, backend));
          }
          if (opts.validateSpawn && backend === "hooks_only" && harness !== "cursor") {
            for (const c of await handoffChecks(paths, harness, parentLeaseId, tier, opts)) {
              push(out, c);
            }
          }
        } catch (err) {
          push(out, {
            id: `live_spawn:${harness}:${backend}`,
            harness,
            backend,
            severity: "fail",
            detail: err instanceof Error ? err.message : String(err),
            hint:
              String(err).includes("EPERM")
                ? "Sandbox blocked config — run smoke unsandboxed."
                : undefined,
          });
        } finally {
          mcp?.stop();
          if (prevCanary === undefined) delete process.env[CANARY_ENV];
          else process.env[CANARY_ENV] = prevCanary;
        }
      }
    }
  } finally {
    if (prevLease === undefined) delete process.env.HUNGRY_AGENTS_LEASE_ID;
    else process.env.HUNGRY_AGENTS_LEASE_ID = prevLease;
  }
  return out;
}

/** Runs one unfinished and one finished child with their leases draining. */
async function handoffChecks(
  paths: HungryPaths,
  harness: HarnessId,
  parentLeaseId: string,
  tier: string,
  opts: { spawnTimeoutMs?: number; spawnPollMs?: number },
): Promise<SmokeCheck[]> {
  const out: SmokeCheck[] = [];
  const previous = process.env[SMOKE_DRAIN_ENV];
  process.env[SMOKE_DRAIN_ENV] = "1";
  try {
    for (const scenario of ["unfinished", "finished"] as const) {
      const res = await runSpawn(
        {
          tier: tier as "medium",
          cli: harness,
          prompt: buildHandoffSpawnPrompt(harness, scenario),
          parent_lease_id: parentLeaseId,
          terminal_backend: "hooks_only",
          detach: true,
        },
        paths,
      );
      out.push(
        await validateHandoff(
          paths,
          harness,
          scenario,
          res.child_lease_id ?? "",
          opts.spawnTimeoutMs,
          opts.spawnPollMs,
        ),
      );
    }
  } finally {
    if (previous === undefined) delete process.env[SMOKE_DRAIN_ENV];
    else process.env[SMOKE_DRAIN_ENV] = previous;
  }
  return out;
}

function collectChildSessionBundles(
  checks: SmokeCheck[],
): ChildIntrospectionBundle[] {
  const out: ChildIntrospectionBundle[] = [];
  for (const c of checks) {
    if (!c.id.endsWith(":child_bundle")) continue;
    const bundle = c.evidence?.bundle;
    if (bundle && typeof bundle === "object") {
      out.push(bundle as ChildIntrospectionBundle);
    }
  }
  return out;
}

function buildAgentFeedback(checks: SmokeCheck[]): string {
  const fails = checks.filter((c) => c.severity === "fail");
  const warns = checks.filter((c) => c.severity === "warn");
  const bundles = collectChildSessionBundles(checks);
  const lines = [
    "## Hungry Agents smoke feedback",
    "",
    `pass=${checks.filter((c) => c.severity === "pass").length} warn=${warns.length} fail=${fails.length} skip=${checks.filter((c) => c.severity === "skip").length}`,
    "",
  ];
  if (bundles.length) {
    lines.push("### Child session introspection");
    lines.push("");
    for (const b of bundles) {
      const q = b.quota_probe;
      const quotaLine = q
        ? `quota ${q.account_id} ok=${q.ok} status=${q.status}` +
          (q.readings.length
            ? ` windows=${q.readings.map((r) => `${r.window_id}:${Math.round(r.utilization * 100)}%`).join(", ")}`
            : "")
        : "quota probe skipped";
      lines.push(
        `- **${b.harness}@${b.backend}** child=\`${b.child_lease_id.slice(0, 8)}…\` suspicion=${b.child_status.suspicion} result=${b.result_message?.body ?? "—"}; ${quotaLine}`,
      );
      if (b.parent_mail_preview.hook_context_block) {
        lines.push(
          "  - parent hook preview:\n```\n" +
            b.parent_mail_preview.hook_context_block.trimEnd() +
            "\n```",
        );
      }
    }
    lines.push("");
  }
  if (fails.length) {
    lines.push("### Failures (fix first)");
    for (const f of fails) {
      lines.push(`- **${f.id}**: ${f.detail}`);
      if (f.hint) lines.push(`  - hint: ${f.hint}`);
    }
    lines.push("");
  }
  if (warns.length) {
    lines.push("### Warnings");
    for (const w of warns.slice(0, 15)) {
      lines.push(`- **${w.id}**: ${w.detail}`);
    }
    if (warns.length > 15) lines.push(`- … and ${warns.length - 15} more`);
    lines.push("");
  }
  return lines.join("\n");
}

export async function runSmoke(
  paths: HungryPaths = resolveHungryPaths(),
  options: SmokeRunOptions = {},
): Promise<SmokeReport> {
  const harnesses = options.harnesses ?? [...HARNESS_IDS];
  const backends =
    options.backends ??
    ([...DEFAULT_BACKENDS] as SmokeRunOptions["backends"]);
  const checks: SmokeCheck[] = [];
  const live = options.live === true;
  const liveSpawn = options.liveSpawn === true;
  const mode = liveSpawn ? "live_spawn" : live ? "live" : "offline";

  push(checks, skillLinkCheck());
  push(checks, configReadableCheck(paths));

  const doctor = runDoctor(paths);
  for (const c of doctor.checks) {
    push(checks, doctorToSmoke(c));
  }

  const bundles = resolveDistBundlePaths();
  for (const key of ["cliMjs", "shimMjs", "hookMjs", "mcpMjs"] as const) {
    const p = bundles[key];
    push(checks, {
      id: `global:bundle:${key}`,
      severity: existsSync(p) ? "pass" : "fail",
      detail: p,
    });
  }

  let config = createEmptyConfig();
  try {
    config = loadConfig(paths);
  } catch {
    // Already reported via configReadableCheck / doctor:config_file (e.g. sandbox EPERM).
  }
  let store: FsStateStore | null = null;
  try {
    store = new FsStateStore(paths);
  } catch {
    // Already reported via doctor:state_directory (e.g. sandbox EPERM).
  }

  for (const harness of harnesses) {
    const acctCheck = harnessAccountCheck(harness, config.accounts);
    push(checks, acctCheck);
    const hasAccount = acctCheck.severity === "pass";
    for (const c of await harnessArtifactsCheck(harness, paths, hasAccount)) {
      push(checks, c);
    }
    if (hasAccount) {
      for (const c of agyProfileIntegrationCheck(harness)) {
        push(checks, c);
      }
    }
  }

  for (const c of checkMcpRendering(harnesses)) {
    push(checks, c);
  }

  if (live) {
    for (const c of backendChecks(paths, backends ?? [], true)) {
      push(checks, c);
    }

    const leaseId =
      options.parentLeaseId?.trim() ||
      process.env.HUNGRY_AGENTS_LEASE_ID?.trim();
    if (leaseId) {
      for (const h of HOOK_HARNESSES) {
        if (!harnesses.includes(h)) continue;
        const account = config.accounts.find((a) => a.enabled && a.cli === h);
        if (!account) continue;
        push(checks, runHookSubprocessSmoke(h, paths, leaseId, account));
      }
    } else {
      push(checks, {
        id: "live:parent_lease",
        severity: "warn",
        detail: "No HUNGRY_AGENTS_LEASE_ID — skipped live hook subprocess probes",
        hint: "Start a shim session or pass --parent-lease for hook smoke.",
      });
    }
  } else {
    for (const c of backendChecks(paths, backends ?? [], false)) {
      push(checks, c);
    }
  }

  if (liveSpawn) {
    const parent =
      options.parentLeaseId?.trim() ||
      process.env.HUNGRY_AGENTS_LEASE_ID?.trim();
    if (!parent) {
      push(checks, {
        id: "live_spawn:parent_lease",
        severity: "fail",
        detail: "live spawn requires parent lease",
        hint: "Export HUNGRY_AGENTS_LEASE_ID from a running parent or use --parent-lease.",
      });
    } else {
      const tier = options.tier ?? "medium";
      for (const c of await liveSpawnChecks(
        paths,
        harnesses,
        backends ?? [],
        parent,
        tier,
        {
          validateSpawn: options.validateSpawn === true,
          spawnTimeoutMs: options.spawnTimeoutMs,
          spawnPollMs: options.spawnPollMs,
          childQuotaProbe: options.childQuotaProbe,
        },
      )) {
        push(checks, c);
      }
    }
  }

  const child_sessions = collectChildSessionBundles(checks);

  if (options.matrixOutput?.trim()) {
    const { writeFileSync } = await import("node:fs");
    const payload = {
      ok: !checks.some((c) => c.severity === "fail"),
      mode,
      harnesses,
      backends_tested: backends ?? [],
      checks,
      child_sessions,
      agent_feedback: buildAgentFeedback(checks),
    };
    writeFileSync(
      options.matrixOutput.trim(),
      JSON.stringify(payload, null, 2) + "\n",
      "utf8",
    );
  }

  const strict = options.strict === true;
  const hasFail = checks.some((c) => c.severity === "fail");
  const hasWarn = checks.some((c) => c.severity === "warn");
  const ok = !hasFail && (!strict || !hasWarn);

  return {
    ok,
    mode,
    harnesses,
    backends_tested: backends ?? [],
    checks,
    child_sessions: child_sessions.length ? child_sessions : undefined,
    agent_feedback: buildAgentFeedback(checks),
  };
}