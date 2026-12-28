import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runDoctor } from "./doctor.js";
import { createEmptyConfig, loadConfig } from "../config/schema.js";
import { CANARY_ENV } from "../hooks/canary.js";
import { closeChild } from "../orchestration/close.js";
import { runSpawn } from "../orchestration/spawn.js";
import { listTerminalBackends, resolveSpawnTerminalBackend } from "../orchestration/terminal-backends/registry.js";
import { type HungryPaths, resolveHungryPaths } from "../paths.js";
import { HUNGRY_AGY_HOOK_SET_ID, resolveAgyHooksJsonPath, resolveAgyMcpConfigPath } from "../launch/agy-hooks.js";
import { harnessArtifactPaths, readJsonObject, resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import { prepareSessionLaunchConfig } from "../launch/profile-setup.js";
import { findBinary } from "../harness/find-binary.js";
import { SMOKE_DRAIN_ENV } from "../scheduler/rollover-engine.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  type AccountSpec,
  type CapabilityTier,
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  type HarnessId,
  type HungryConfig,
} from "../types.js";
import { checkMcpRendering, startMcpProbe } from "./mcp.js";
import { modelListChecks, modelTurnChecks } from "./models.js";
import {
  buildHandoffSpawnPrompt,
  buildMatrixSpawnPrompt,
  buildPassthroughSpawnPrompt,
  HANDOFF_CASES,
  passthroughCase,
  validateHandoff,
  validatePassthrough,
  validatePostSpawn,
} from "./post-spawn-validate.js";
import { checksAbout, errorText, type ChildIntrospectionBundle, type SmokeCheck, type SmokeReport, type SmokeRunOptions } from "./types.js";

const globalCheck = checksAbout("global");

/** The config, or an empty one: `global:config_readable` already reports why it can't be read. */
function readableConfig(paths: HungryPaths): HungryConfig {
  try {
    return loadConfig(paths);
  } catch {
    return createEmptyConfig();
  }
}

const accountFor = (config: HungryConfig, harness: HarnessId) =>
  config.accounts.find((a) => a.enabled && a.cli === harness);

function skillLinkCheck(): SmokeCheck {
  const link = join(homedir(), ".agents", "skills", "hungry-agents");
  return existsSync(link)
    ? globalCheck("skill_link", "pass", `Linked ${link}`)
    : globalCheck("skill_link", "warn", `Missing ${link}`, {
        hint: "Run `hungry-agents install` (skill renamed from orchestration; distinct from Orca's skill).",
      });
}

function configReadableCheck({ configFile }: HungryPaths): SmokeCheck {
  try {
    readFileSync(configFile, "utf8");
    return globalCheck("config_readable", "pass", configFile);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return globalCheck("config_readable", code === "ENOENT" ? "warn" : "fail", errorText(err), {
      hint:
        code === "EPERM"
          ? "agy sandbox blocks ~/.config — run smoke from an unsandboxed shell."
          : "Run `hungry-agents login <cli>` to create config.",
      evidence: { path: configFile, code },
    });
  }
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

/** Whether an account exists for the harness, and what installing left on disk for it. */
async function harnessChecks(harness: HarnessId, config: HungryConfig, paths: HungryPaths): Promise<SmokeCheck[]> {
  const check = checksAbout(harness, { harness });
  const accounts = config.accounts.filter((a) => a.enabled && a.cli === harness);
  if (accounts.length === 0) {
    return [
      check("account", "skip", "No enabled account — skipping harness-specific probes", {
        hint: `hungry-agents login ${harness} <name>`,
      }),
    ];
  }
  const account = check("account", "pass", accounts.map((a) => a.id).join(", "));
  const artifacts = harnessArtifactPaths(paths);
  switch (harness) {
    case "claude": {
      const hooks = join(artifacts.claudePluginDir, "hooks", "hooks.json");
      const mcp = join(artifacts.claudePluginDir, ".mcp.json");
      return [
        account,
        check("artifacts:hooks", existsSync(hooks), hooks),
        check("artifacts:mcp", existsSync(mcp) ? "pass" : "warn", mcp),
      ];
    }
    case "agy": {
      const settings = artifacts.agySettingsFile;
      // Read-only: a session launch installs these; a smoke check must not.
      const hooks = resolveAgyHooksJsonPath();
      const mcp = resolveAgyMcpConfigPath();
      const servers = readJsonObject(mcp)["mcpServers"] as Record<string, unknown> | undefined;
      return [
        account,
        check("artifacts:session_settings", existsSync(settings) ? "pass" : "warn", settings),
        check("profile:hooks_json", Boolean(readJsonObject(hooks)[HUNGRY_AGY_HOOK_SET_ID]), hooks, {
          hint: "Run `hungry-agents open --cli agy` once to refresh profile hooks.",
        }),
        check("profile:mcp_config", Boolean(servers?.["hungry-agents"]), mcp, {
          hint: "agy loads MCP from ~/.gemini/config/mcp_config.json (agy ignores GEMINI_CONFIG_DIR).",
        }),
      ];
    }
    case "opencode":
      return [account, await openCodePluginCheck(artifacts.opencodePluginStub)];
    default:
      return [account];
  }
}

const HOOK_REPLY_SIGNS = ["Quota-managed", "injectSteps", "additionalContext", '"allow":true'];

/** Runs the real hook bundle as the harness would at session start. */
function sessionStartHookCheck(account: AccountSpec, paths: HungryPaths, leaseId: string): SmokeCheck {
  const harness = account.cli;
  const check = checksAbout(`${harness}:hook`, { harness });
  const store = new FsStateStore(paths);
  const lease = store.getLease(leaseId);
  if (!lease) return check("session_start", "skip", `Lease ${leaseId} not found in state`);
  const modelSpec = account.models[lease.tier] ?? account.models.medium;
  if (!modelSpec) return check("session_start", "skip", `No model spec for tier ${lease.tier}`);
  const bundles = resolveDistBundlePaths();
  const { env } = prepareSessionLaunchConfig({
    account,
    modelSpec,
    lease,
    handoffFilePath: store.handoffFilePath(leaseId),
    userArgv: [],
    paths,
  });
  try {
    const stdout = execFileSync(
      bundles.nodeExecPath,
      [bundles.hookMjs, "--harness", harness, "--event", "SessionStart"],
      { env: { ...env, HUNGRY_AGENTS_LEASE_ID: leaseId }, encoding: "utf8", input: "{}", timeout: 15_000 },
    );
    const answered = stdout.trim() === "{}" || HOOK_REPLY_SIGNS.some((sign) => stdout.includes(sign));
    return check(
      "session_start",
      answered ? "pass" : "warn",
      `hook exited; stdout ${stdout.trim().slice(0, 120)}`,
      { evidence: { stdout_len: stdout.length } },
    );
  } catch (err) {
    return check("session_start", "fail", errorText(err), {
      hint: "Verify hook.mjs path and account profile env (GEMINI_CONFIG_DIR / CLAUDE_CONFIG_DIR / GROK_HOME).",
    });
  }
}

const BACKEND_HINTS: Record<string, string> = {
  rex: "Install Rex and ensure `rex ls` works outside agy sandbox, or use hooks_only.",
  internal: "Requires supervisor / PTY stack.",
};

function backendChecks(paths: HungryPaths, backends: string[], live: boolean): SmokeCheck[] {
  const listed = listTerminalBackends(paths);
  return backends.flatMap((id) => {
    const check = checksAbout(`backend:${id}`, { backend: id });
    const row = listed.find((b) => b.id === id);
    if (!row) return [check("registered", "fail", "Unknown backend id")];
    const available = check(
      "available",
      row.available ? "pass" : live ? "warn" : "skip",
      row.available ? row.label : `${row.label} not available in this environment`,
      { hint: BACKEND_HINTS[id] },
    );
    if (!live || id !== "rex") return [available];
    const resolved = resolveSpawnTerminalBackend(id);
    return [
      available,
      check("resolve", resolved === id ? "pass" : "warn", `resolveSpawnTerminalBackend → ${resolved}`),
    ];
  });
}

async function withEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Starts one real child and, when asked, checks that it did its job. */
/** Ends the children that were checked: an interactive CLI stays at its prompt after it reports. */
async function closeChildren(paths: HungryPaths, parentLeaseId: string, ids: string[]): Promise<string[]> {
  const store = new FsStateStore(paths);
  const left: string[] = [];
  for (const id of ids) {
    try {
      const { ok } = await closeChild(store, paths, { child_lease_id: id, actor_lease_id: parentLeaseId, force: true });
      if (!ok) left.push(`${id}: still running`);
    } catch (err) {
      left.push(`${id}: ${errorText(err)}`);
    }
  }
  return left;
}

async function spawnAndCheck(
  paths: HungryPaths,
  harness: HarnessId,
  backend: string,
  parentLeaseId: string,
  options: SmokeRunOptions,
): Promise<SmokeCheck[]> {
  const check = checksAbout(`live_spawn:${harness}`, { harness, backend });
  const canary = randomBytes(3).toString("hex");
  // Cursor gets no shared servers, so there is nothing to look for.
  const mcp = options.validateSpawn && harness !== "cursor" ? startMcpProbe(paths) : null;
  const checks: SmokeCheck[] = [];
  const started: string[] = [];
  const start = async (env: Record<string, string>, request: Parameters<typeof runSpawn>[0]) => {
    const spawned = await withEnv(env, () => runSpawn(request, paths));
    if (spawned.ok && spawned.child_lease_id) started.push(spawned.child_lease_id);
    return spawned;
  };
  try {
    const childEnv = {
      HUNGRY_AGENTS_LEASE_ID: parentLeaseId,
      ...(options.validateSpawn ? { [CANARY_ENV]: canary } : {}),
    };
    const request = {
      tier: (options.tier ?? "medium") as CapabilityTier,
      cli: harness,
      parent_lease_id: parentLeaseId,
      terminal_backend: backend,
      detach: true,
    };
    const prompt = buildMatrixSpawnPrompt(harness, backend);
    const spawned = await start(childEnv, { ...request, prompt });
    const { ok, child_lease_id, spawn_id, terminal_backend } = spawned;
    checks.push(
      check(
        backend,
        ok,
        ok
          ? `child_lease=${child_lease_id?.slice(0, 8)}… backend=${terminal_backend}`
          : `spawn failed backend=${terminal_backend}`,
        { evidence: { child_lease_id, spawn_id, terminal_backend } },
      ),
    );
    if (options.validateSpawn) {
      checks.push(
        ...(await validatePostSpawn(paths, {
          harness,
          backend,
          parentLeaseId,
          spawn: spawned,
          timeoutMs: options.spawnTimeoutMs,
          pollMs: options.spawnPollMs,
          childQuotaProbe: options.childQuotaProbe,
          canary,
        })),
      );
      if (mcp && ok) checks.push(await mcp.check(harness, backend));
    }
    // Args after `--` only reach an interactive child, and rex is the backend here that has one.
    const extra = passthroughCase(harness, canary, process.cwd());
    if (options.validateSpawn && backend === "rex" && extra) {
      const child = await start(childEnv, { ...request, prompt: buildPassthroughSpawnPrompt(harness), interactive: true, extraArgs: extra.args });
      const id = child.child_lease_id ?? "";
      const { spawnTimeoutMs, spawnPollMs } = options;
      checks.push(await validatePassthrough(paths, harness, backend, id, extra.code, spawnTimeoutMs, spawnPollMs));
    }
    if (options.validateSpawn && backend === "hooks_only" && harness !== "cursor") {
      const { spawnTimeoutMs, spawnPollMs } = options;
      for (const scenario of HANDOFF_CASES) {
        const prompt = buildHandoffSpawnPrompt(harness, scenario);
        const child = await start({ ...childEnv, [SMOKE_DRAIN_ENV]: "1" }, { ...request, prompt });
        const id = child.child_lease_id ?? "";
        checks.push(await validateHandoff(paths, harness, scenario, id, spawnTimeoutMs, spawnPollMs));
      }
    }
  } catch (err) {
    const hint = String(err).includes("EPERM") ? "Sandbox blocked config — run smoke unsandboxed." : undefined;
    checks.push(check(backend, "fail", errorText(err), { hint }));
  } finally {
    mcp?.stop();
  }
  // Without validation nothing has waited for them, so closing would cut them off.
  const keep = options.keepFailed && checks.some((c) => c.severity === "fail");
  if (options.validateSpawn && !keep) {
    const left = await closeChildren(paths, parentLeaseId, started);
    if (left.length) checks.push(check(`${backend}:close`, "warn", left.join("; ")));
  }
  return checks;
}

async function liveSpawnChecks(
  paths: HungryPaths,
  config: HungryConfig,
  harnesses: HarnessId[],
  backends: string[],
  parentLeaseId: string | undefined,
  options: SmokeRunOptions,
): Promise<SmokeCheck[]> {
  const parentCheck = checksAbout("live_spawn");
  if (!parentLeaseId) {
    return [
      parentCheck("parent_lease", "fail", "live spawn requires parent lease", {
        hint: "Export HUNGRY_AGENTS_LEASE_ID from a running parent or use --parent-lease.",
      }),
    ];
  }
  if (!existsSync(join(paths.leasesDir, `${parentLeaseId}.json`))) {
    return [
      parentCheck("parent_lease", "fail", `Parent lease ${parentLeaseId} not in state`, {
        hint: "Run smoke from a hungry-agents session (HUNGRY_AGENTS_LEASE_ID set).",
      }),
    ];
  }
  const checks: SmokeCheck[] = [];
  for (const harness of harnesses) {
    const check = checksAbout(`live_spawn:${harness}`, { harness });
    if (!accountFor(config, harness)) {
      // Cursor is not a required target; a silent skip elsewhere reads as covered.
      const severity = harness === "cursor" ? "skip" : "warn";
      const hint = `hungry-agents login ${harness} <name>`;
      checks.push(check("skip", severity, "No account, so this harness was not tested", { hint }));
      continue;
    }
    if (harness !== "opencode" && !findBinary(HARNESS_BINARY_NAMES[harness])) {
      checks.push(check("binary", "warn", "Upstream binary not on PATH"));
    }
    for (const backend of backends) {
      const skip = checksAbout(`live_spawn:${harness}`, { harness, backend });
      const listed = listTerminalBackends(paths).find((b) => b.id === backend);
      if (listed && !listed.available) {
        checks.push(skip(backend, "skip", "Backend unavailable"));
      } else if (backend === "internal") {
        checks.push(
          skip(backend, "skip", "Skipped in smoke matrix (use manual internal spawn test)", {
            hint: "internal requires supervisor; test with explicit spawn --terminal-backend internal",
          }),
        );
      } else {
        checks.push(...(await spawnAndCheck(paths, harness, backend, parentLeaseId, options)));
      }
    }
  }
  return checks;
}

function describeChild(b: ChildIntrospectionBundle): string[] {
  const q = b.quota_probe;
  const windows = q?.readings.map((r) => `${r.window_id}:${Math.round(r.utilization * 100)}%`).join(", ");
  const quota = q
    ? `quota ${q.account_id} ok=${q.ok} status=${q.status}${windows ? ` windows=${windows}` : ""}`
    : "quota probe skipped";
  const preview = b.parent_mail_preview.hook_context_block.trimEnd();
  return [
    `- **${b.harness}@${b.backend}** child=\`${b.child_lease_id.slice(0, 8)}…\` suspicion=${b.child_status.suspicion} result=${b.result_message?.body ?? "—"}; ${quota}`,
    ...(preview ? [`  - parent hook preview:\n\`\`\`\n${preview}\n\`\`\``] : []),
  ];
}

const MAX_WARNINGS = 15;

function buildAgentFeedback(checks: SmokeCheck[], children: ChildIntrospectionBundle[]): string {
  const ofSeverity = (severity: string) => checks.filter((c) => c.severity === severity);
  const fails = ofSeverity("fail");
  const warns = ofSeverity("warn");
  const line = (c: SmokeCheck) => `- **${c.id}**: ${c.detail}`;
  const section = (title: string, lines: string[]) => (lines.length ? [`### ${title}`, ...lines, ""] : []);
  return [
    "## Hungry Agents smoke feedback",
    "",
    `pass=${ofSeverity("pass").length} warn=${warns.length} fail=${fails.length} skip=${ofSeverity("skip").length}`,
    "",
    ...section("Child session introspection", children.flatMap(describeChild)),
    ...section(
      "Failures (fix first)",
      fails.flatMap((c) => (c.hint ? [line(c), `  - hint: ${c.hint}`] : [line(c)])),
    ),
    ...section("Warnings", [
      ...warns.slice(0, MAX_WARNINGS).map(line),
      ...(warns.length > MAX_WARNINGS ? [`- … and ${warns.length - MAX_WARNINGS} more`] : []),
    ]),
  ].join("\n");
}

export async function runSmoke(
  paths: HungryPaths = resolveHungryPaths(),
  options: SmokeRunOptions = {},
): Promise<SmokeReport> {
  const { harnesses = [...HARNESS_IDS], backends = ["hooks_only", "rex", "internal"] } = options;
  const live = options.live === true;
  const config = readableConfig(paths);
  const bundles = resolveDistBundlePaths();
  const parentLeaseId = options.parentLeaseId?.trim() || process.env["HUNGRY_AGENTS_LEASE_ID"]?.trim();

  const checks = [
    skillLinkCheck(),
    configReadableCheck(paths),
    ...runDoctor(paths).checks.map((c) => checksAbout("doctor")(c.name, c.status, c.detail)),
    ...(["cliMjs", "sessionMjs", "hookMjs", "mcpMjs"] as const).map((key) =>
      globalCheck(`bundle:${key}`, existsSync(bundles[key]), bundles[key]),
    ),
    ...(await Promise.all(harnesses.map((harness) => harnessChecks(harness, config, paths)))).flat(),
    ...checkMcpRendering(harnesses),
    ...backendChecks(paths, backends, live),
  ];
  if (live && parentLeaseId) {
    for (const harness of harnesses) {
      const account = accountFor(config, harness);
      if (account && harness !== "cursor") checks.push(sessionStartHookCheck(account, paths, parentLeaseId));
    }
  } else if (live) {
    checks.push(
      checksAbout("live")(
        "parent_lease",
        "warn",
        "No HUNGRY_AGENTS_LEASE_ID — skipped live hook subprocess probes",
        { hint: "Start a session with `hungry-agents open` or pass --parent-lease for hook smoke." },
      ),
    );
  }
  if (live) {
    const accounts = config.accounts.filter((a) => a.enabled && harnesses.includes(a.cli));
    checks.push(...(await Promise.all(accounts.map((a) => modelListChecks(a, paths)))).flat());
  }
  if (options.liveSpawn) {
    // One harness at a time: starting every CLI at once is slow enough to time some out.
    for (const harness of harnesses) {
      const account = accountFor(config, harness);
      if (account) checks.push(...(await modelTurnChecks(account)));
    }
    checks.push(...(await liveSpawnChecks(paths, config, harnesses, backends, parentLeaseId, options)));
  }

  const children = checks.flatMap((c) => (c.evidence?.["bundle"] as ChildIntrospectionBundle | undefined) ?? []);
  const report: SmokeReport = {
    ok: !checks.some((c) => c.severity === "fail" || (options.strict && c.severity === "warn")),
    mode: options.liveSpawn ? "live_spawn" : live ? "live" : "offline",
    harnesses,
    backends_tested: backends,
    checks,
    child_sessions: children.length ? children : undefined,
    agent_feedback: buildAgentFeedback(checks, children),
  };
  if (options.matrixOutput?.trim()) {
    writeFileSync(options.matrixOutput.trim(), JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  return report;
}
