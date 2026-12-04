import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { expandTilde, HungryPaths, resolveHungryPaths } from "../paths.js";
import {
  AccountSpec,
  CAPABILITY_TIERS,
  CapabilityTier,
  COLLECTOR_KINDS,
  CollectorKind,
  DefaultsConfig,
  HARNESS_IDS,
  HarnessId,
  HungryConfig,
  ModelTierSpec,
  TierRole,
  WindowKind,
  WindowPacing,
  WindowSpec,
} from "../types.js";

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

export const DEFAULT_CONFIG_VALUES: DefaultsConfig = {
  default_tier: "medium",
  warn_watermark: 0.85,
  fuse_watermark: 0.90,
  hard_abort_watermark: 0.93,
  wrap_up_grace_calls: 4,
  probe_interval_sec: 180,
  max_probe_staleness_sec: 600,
  sticky_bonus: 0.02,
  allow_git_commit_no_verify: false,
};

function expectRecord(val: unknown, ctx: string): Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    throw new ConfigValidationError(`${ctx} must be a table/object`);
  }
  return val as Record<string, unknown>;
}

function expectFraction(
  val: unknown,
  ctx: string,
  opts: { allowZero?: boolean; max?: number } = {},
): number {
  const max = opts.max ?? 1.0;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new ConfigValidationError(`${ctx} must be a finite number`);
  }
  if (opts.allowZero ? val < 0 : val <= 0) {
    throw new ConfigValidationError(
      `${ctx} must be ${opts.allowZero ? ">=" : ">"} 0 (got ${val})`,
    );
  }
  if (val > max) {
    throw new ConfigValidationError(`${ctx} must be <= ${max} (got ${val})`);
  }
  return val;
}

function parseDefaults(raw: unknown): DefaultsConfig {
  if (raw === undefined) {
    return { ...DEFAULT_CONFIG_VALUES };
  }
  const obj = expectRecord(raw, "defaults");
  const defaultTier = (obj.default_tier ??
    DEFAULT_CONFIG_VALUES.default_tier) as CapabilityTier;
  if (!CAPABILITY_TIERS.includes(defaultTier)) {
    throw new ConfigValidationError(
      `defaults.default_tier must be one of ${CAPABILITY_TIERS.join(", ")}`,
    );
  }

  const warn =
    obj.warn_watermark !== undefined
      ? expectFraction(obj.warn_watermark, "defaults.warn_watermark")
      : DEFAULT_CONFIG_VALUES.warn_watermark;
  const fuse =
    obj.fuse_watermark !== undefined
      ? expectFraction(obj.fuse_watermark, "defaults.fuse_watermark")
      : DEFAULT_CONFIG_VALUES.fuse_watermark;
  const hardAbort =
    obj.hard_abort_watermark !== undefined
      ? expectFraction(obj.hard_abort_watermark, "defaults.hard_abort_watermark")
      : DEFAULT_CONFIG_VALUES.hard_abort_watermark;

  if (!(warn < fuse && fuse <= hardAbort)) {
    throw new ConfigValidationError(
      `Watermarks must satisfy warn_watermark (${warn}) < fuse_watermark (${fuse}) <= hard_abort_watermark (${hardAbort})`,
    );
  }

  const graceCalls =
    obj.wrap_up_grace_calls !== undefined
      ? Number(obj.wrap_up_grace_calls)
      : DEFAULT_CONFIG_VALUES.wrap_up_grace_calls;
  if (!Number.isInteger(graceCalls) || graceCalls < 0 || graceCalls > 20) {
    throw new ConfigValidationError(
      `defaults.wrap_up_grace_calls must be an integer in [0, 20]`,
    );
  }

  const probeInterval =
    obj.probe_interval_sec !== undefined
      ? Number(obj.probe_interval_sec)
      : DEFAULT_CONFIG_VALUES.probe_interval_sec;
  if (!Number.isFinite(probeInterval) || probeInterval < 10) {
    throw new ConfigValidationError(`defaults.probe_interval_sec must be >= 10`);
  }

  const maxStaleness =
    obj.max_probe_staleness_sec !== undefined
      ? Number(obj.max_probe_staleness_sec)
      : DEFAULT_CONFIG_VALUES.max_probe_staleness_sec;
  if (!Number.isFinite(maxStaleness) || maxStaleness < probeInterval) {
    throw new ConfigValidationError(
      `defaults.max_probe_staleness_sec (${maxStaleness}) must be >= probe_interval_sec (${probeInterval})`,
    );
  }

  const stickyBonus =
    obj.sticky_bonus !== undefined
      ? expectFraction(obj.sticky_bonus, "defaults.sticky_bonus", {
          allowZero: true,
          max: 1.0,
        })
      : DEFAULT_CONFIG_VALUES.sticky_bonus;

  return {
    default_tier: defaultTier,
    warn_watermark: warn,
    fuse_watermark: fuse,
    hard_abort_watermark: hardAbort,
    wrap_up_grace_calls: graceCalls,
    probe_interval_sec: probeInterval,
    max_probe_staleness_sec: maxStaleness,
    sticky_bonus: stickyBonus,
    allow_git_commit_no_verify: Boolean(
      obj.allow_git_commit_no_verify ??
        DEFAULT_CONFIG_VALUES.allow_git_commit_no_verify,
    ),
  };
}

function parseWindow(raw: unknown, ctx: string): WindowSpec {
  const obj = expectRecord(raw, ctx);
  if (typeof obj.id !== "string" || obj.id.trim() === "") {
    throw new ConfigValidationError(`${ctx}.id must be a non-empty string`);
  }
  const kind = (obj.kind ?? "rolling") as WindowKind;
  if (kind !== "rolling" && kind !== "calendar") {
    throw new ConfigValidationError(
      `${ctx}.kind must be "rolling" or "calendar"`,
    );
  }
  const durationHours = Number(obj.duration_hours);
  if (!Number.isFinite(durationHours) || durationHours <= 0) {
    throw new ConfigValidationError(`${ctx}.duration_hours must be > 0`);
  }
  let anchorIso: string | undefined;
  if (kind === "calendar") {
    if (typeof obj.anchor_iso !== "string" || Number.isNaN(Date.parse(obj.anchor_iso))) {
      throw new ConfigValidationError(
        `${ctx}.anchor_iso must be a valid ISO-8601 timestamp when kind = "calendar"`,
      );
    }
    anchorIso = obj.anchor_iso;
  }
  const hardLimit =
    obj.hard_limit !== undefined
      ? expectFraction(obj.hard_limit, `${ctx}.hard_limit`)
      : 0.90;
  const target =
    obj.target !== undefined
      ? expectFraction(obj.target, `${ctx}.target`)
      : hardLimit;
  if (target > hardLimit) {
    throw new ConfigValidationError(
      `${ctx}.target (${target}) cannot exceed hard_limit (${hardLimit})`,
    );
  }
  const pacing = (obj.pacing ?? "none") as WindowPacing;
  if (pacing !== "none" && pacing !== "corridor") {
    throw new ConfigValidationError(
      `${ctx}.pacing must be "none" or "corridor"`,
    );
  }
  const burstAllowance =
    obj.burst_allowance !== undefined
      ? expectFraction(obj.burst_allowance, `${ctx}.burst_allowance`, {
          allowZero: true,
          max: 1.0,
        })
      : pacing === "corridor"
        ? 0.15
        : 0.0;

  return {
    id: obj.id.trim(),
    kind,
    duration_hours: durationHours,
    anchor_iso: anchorIso,
    target,
    hard_limit: hardLimit,
    pacing,
    burst_allowance: burstAllowance,
  };
}

function parseModelTier(
  raw: unknown,
  ctx: string,
  validWindowIds: Set<string>,
): ModelTierSpec {
  const obj = expectRecord(raw, ctx);
  const role = (obj.role ?? "primary") as TierRole;
  if (role !== "primary" && role !== "overflow") {
    throw new ConfigValidationError(
      `${ctx}.role must be "primary" or "overflow"`,
    );
  }
  const effort = obj.effort as ModelTierSpec["effort"];
  if (
    effort !== undefined &&
    !["low", "medium", "high", "xhigh", "max"].includes(effort)
  ) {
    throw new ConfigValidationError(
      `${ctx}.effort must be one of low, medium, high, xhigh, max`,
    );
  }
  let windows: string[] | undefined;
  if (obj.windows !== undefined) {
    if (!Array.isArray(obj.windows) || obj.windows.some((w) => typeof w !== "string")) {
      throw new ConfigValidationError(`${ctx}.windows must be an array of window IDs`);
    }
    windows = obj.windows as string[];
    for (const wid of windows) {
      if (!validWindowIds.has(wid)) {
        throw new ConfigValidationError(
          `${ctx}.windows references unknown window "${wid}"`,
        );
      }
    }
  }
  const turnCost =
    obj.optimistic_turn_cost !== undefined
      ? expectFraction(obj.optimistic_turn_cost, `${ctx}.optimistic_turn_cost`, {
          allowZero: true,
          max: 0.5,
        })
      : 0.002;

  return {
    model: typeof obj.model === "string" && obj.model.trim() !== "" ? obj.model.trim() : undefined,
    effort,
    role,
    windows,
    optimistic_turn_cost: turnCost,
  };
}

export function validateConfigObject(
  raw: unknown,
  paths: HungryPaths = resolveHungryPaths(),
): HungryConfig {
  const root = expectRecord(raw, "config");
  const version = root.version ?? 1;
  if (version !== 1) {
    throw new ConfigValidationError(`Unsupported config version: ${String(version)}`);
  }

  const defaults = parseDefaults(root.defaults);
  if (!Array.isArray(root.accounts) || root.accounts.length === 0) {
    throw new ConfigValidationError(`config.accounts must be a non-empty array`);
  }

  const seenAccountIds = new Set<string>();
  const accounts: AccountSpec[] = root.accounts.map((item, idx) => {
    const ctx = `accounts[${idx}]`;
    const obj = expectRecord(item, ctx);
    if (typeof obj.id !== "string" || !/^[a-zA-Z0-9._-]+$/.test(obj.id)) {
      throw new ConfigValidationError(
        `${ctx}.id must match /^[a-zA-Z0-9._-]+$/`,
      );
    }
    if (seenAccountIds.has(obj.id)) {
      throw new ConfigValidationError(`Duplicate account id "${obj.id}"`);
    }
    seenAccountIds.add(obj.id);

    const cli = obj.cli as HarnessId;
    if (!HARNESS_IDS.includes(cli)) {
      throw new ConfigValidationError(
        `${ctx}.cli must be one of ${HARNESS_IDS.join(", ")}`,
      );
    }

    const collector = obj.collector as CollectorKind;
    if (!COLLECTOR_KINDS.includes(collector)) {
      throw new ConfigValidationError(
        `${ctx}.collector must be one of ${COLLECTOR_KINDS.join(", ")}`,
      );
    }

    const rawWindows = Array.isArray(obj.windows) ? obj.windows : [];
    const seenWinIds = new Set<string>();
    const windows = rawWindows.map((w, wIdx) => {
      const parsed = parseWindow(w, `${ctx}.windows[${wIdx}]`);
      if (seenWinIds.has(parsed.id)) {
        throw new ConfigValidationError(
          `Duplicate window id "${parsed.id}" on account "${obj.id}"`,
        );
      }
      seenWinIds.add(parsed.id);
      return parsed;
    });

    const overageCapable = Boolean(obj.overage_capable ?? false);
    if (overageCapable && windows.length === 0) {
      throw new ConfigValidationError(
        `${ctx} ("${obj.id}") has overage_capable = true and must declare at least one quota window`,
      );
    }

    const rawModels = expectRecord(obj.models ?? {}, `${ctx}.models`);
    const models: Partial<Record<CapabilityTier, ModelTierSpec>> = {};
    for (const [k, v] of Object.entries(rawModels)) {
      if (!CAPABILITY_TIERS.includes(k as CapabilityTier)) {
        throw new ConfigValidationError(
          `${ctx}.models has invalid tier "${k}" (expected ${CAPABILITY_TIERS.join(", ")})`,
        );
      }
      models[k as CapabilityTier] = parseModelTier(
        v,
        `${ctx}.models.${k}`,
        seenWinIds,
      );
    }
    if (Object.keys(models).length === 0) {
      throw new ConfigValidationError(
        `${ctx} ("${obj.id}") must define at least one capability tier in models`,
      );
    }

    const rawEnv = obj.env !== undefined ? expectRecord(obj.env, `${ctx}.env`) : {};
    const envMap: Record<string, string> = {};
    for (const [ek, ev] of Object.entries(rawEnv)) {
      envMap[ek] = expandTilde(String(ev));
    }

    const profileDir =
      typeof obj.profile_dir === "string" && obj.profile_dir.trim() !== ""
        ? expandTilde(obj.profile_dir.trim())
        : join(paths.profilesDir, obj.id);

    const maxConcurrency =
      obj.max_concurrency !== undefined ? Number(obj.max_concurrency) : undefined;
    if (
      maxConcurrency !== undefined &&
      (!Number.isInteger(maxConcurrency) || maxConcurrency < 1)
    ) {
      throw new ConfigValidationError(
        `${ctx}.max_concurrency must be a positive integer`,
      );
    }

    const rawCollectorOpts =
      obj.collector_options !== undefined
        ? expectRecord(obj.collector_options, `${ctx}.collector_options`)
        : {};

    const extraArgs = Array.isArray(obj.extra_args)
      ? obj.extra_args.map((a) => String(a))
      : [];

    return {
      id: obj.id,
      cli,
      enabled: obj.enabled === undefined ? true : Boolean(obj.enabled),
      overage_capable: overageCapable,
      max_concurrency: maxConcurrency,
      collector,
      collector_options: {
        base_url:
          typeof rawCollectorOpts.base_url === "string"
            ? rawCollectorOpts.base_url
            : undefined,
        bucket_group:
          typeof rawCollectorOpts.bucket_group === "string"
            ? rawCollectorOpts.bucket_group
            : undefined,
        timeout_ms:
          typeof rawCollectorOpts.timeout_ms === "number"
            ? rawCollectorOpts.timeout_ms
            : undefined,
        binary:
          typeof rawCollectorOpts.binary === "string"
            ? expandTilde(rawCollectorOpts.binary)
            : undefined,
      },
      profile_dir: profileDir,
      env: envMap,
      extra_args: extraArgs,
      windows,
      models,
    };
  });

  return {
    version: 1,
    defaults,
    accounts,
  };
}

export function loadConfigFromTomlString(
  tomlText: string,
  paths: HungryPaths = resolveHungryPaths(),
): HungryConfig {
  let parsed: unknown;
  try {
    parsed = parseToml(tomlText);
  } catch (err) {
    throw new ConfigValidationError(
      `Invalid TOML syntax: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateConfigObject(parsed, paths);
}

export function loadConfig(paths: HungryPaths = resolveHungryPaths()): HungryConfig {
  if (!existsSync(paths.configFile)) {
    throw new ConfigValidationError(
      `Config file not found at ${paths.configFile}. Run "hungry-agents init" to generate a starter config.`,
    );
  }
  const raw = readFileSync(paths.configFile, "utf8");
  return loadConfigFromTomlString(raw, paths);
}

export function generateStarterConfigToml(): string {
  return `# hungry-agents configuration (v1)
# Edit window durations, watermarks, profile paths, and model IDs to match your subscriptions.
version = 1

[defaults]
default_tier = "medium"
warn_watermark = 0.85
fuse_watermark = 0.90
hard_abort_watermark = 0.93
wrap_up_grace_calls = 4
probe_interval_sec = 180
max_probe_staleness_sec = 600
sticky_bonus = 0.02
allow_git_commit_no_verify = false

# ---------------------------------------------------------------------------
# 1. Claude Work (overage_capable = true -> fail-closed on stale telemetry)
# ---------------------------------------------------------------------------
[[accounts]]
id = "claude-work"
cli = "claude"
overage_capable = true
collector = "claude-oauth"
profile_dir = "~/.local/share/hungry-agents/profiles/claude-work"

  [[accounts.windows]]
  id = "5h"
  kind = "rolling"
  duration_hours = 5
  target = 0.90
  hard_limit = 0.90
  pacing = "none"

  [[accounts.windows]]
  id = "7d"
  kind = "rolling"
  duration_hours = 168
  target = 0.90
  hard_limit = 0.90
  pacing = "corridor"
  burst_allowance = 0.15

  [accounts.models.max]
  model = "claude-fable"
  effort = "high"
  role = "primary"
  optimistic_turn_cost = 0.008

  [accounts.models.high]
  model = "opus"
  effort = "high"
  role = "primary"
  optimistic_turn_cost = 0.004

  [accounts.models.medium]
  model = "sonnet"
  effort = "medium"
  role = "primary"
  optimistic_turn_cost = 0.0015

  [accounts.models.low]
  model = "haiku"
  effort = "low"
  role = "overflow"
  optimistic_turn_cost = 0.0005

# ---------------------------------------------------------------------------
# 2. Claude Personal
# ---------------------------------------------------------------------------
[[accounts]]
id = "claude-personal"
cli = "claude"
overage_capable = false
collector = "claude-oauth"
profile_dir = "~/.local/share/hungry-agents/profiles/claude-personal"

  [[accounts.windows]]
  id = "5h"
  kind = "rolling"
  duration_hours = 5
  target = 0.90
  hard_limit = 0.92
  pacing = "none"

  [[accounts.windows]]
  id = "7d"
  kind = "rolling"
  duration_hours = 168
  target = 0.90
  hard_limit = 0.92
  pacing = "corridor"
  burst_allowance = 0.15

  [accounts.models.max]
  model = "claude-fable"
  effort = "high"
  role = "primary"
  optimistic_turn_cost = 0.008

  [accounts.models.high]
  model = "opus"
  effort = "high"
  role = "primary"
  optimistic_turn_cost = 0.004

  [accounts.models.medium]
  model = "sonnet"
  effort = "medium"
  role = "primary"
  optimistic_turn_cost = 0.0015

  [accounts.models.low]
  model = "haiku"
  effort = "low"
  role = "overflow"
  optimistic_turn_cost = 0.0005

# ---------------------------------------------------------------------------
# 3. Grok Build Work (overage_capable = true)
# ---------------------------------------------------------------------------
[[accounts]]
id = "grok-work"
cli = "grok"
overage_capable = true
collector = "grok-stdio"
profile_dir = "~/.local/share/hungry-agents/profiles/grok-work"

  [[accounts.windows]]
  id = "7d"
  kind = "rolling"
  duration_hours = 168
  target = 0.90
  hard_limit = 0.90
  pacing = "corridor"
  burst_allowance = 0.15

  [accounts.models.max]
  model = "grok-4.7"
  effort = "high"
  role = "primary"
  optimistic_turn_cost = 0.006

  [accounts.models.high]
  model = "grok-4.7"
  effort = "medium"
  role = "primary"
  optimistic_turn_cost = 0.003

  [accounts.models.medium]
  model = "composer-2.5"
  effort = "medium"
  role = "primary"
  optimistic_turn_cost = 0.0015

  [accounts.models.low]
  model = "composer-2.5"
  effort = "low"
  role = "overflow"
  optimistic_turn_cost = 0.0006

# ---------------------------------------------------------------------------
# 4. Grok Build Personal
# ---------------------------------------------------------------------------
[[accounts]]
id = "grok-personal"
cli = "grok"
overage_capable = false
collector = "grok-stdio"
profile_dir = "~/.local/share/hungry-agents/profiles/grok-personal"

  [[accounts.windows]]
  id = "7d"
  kind = "rolling"
  duration_hours = 168
  target = 0.90
  hard_limit = 0.92
  pacing = "corridor"
  burst_allowance = 0.15

  [accounts.models.max]
  model = "grok-4.7"
  effort = "high"
  role = "primary"
  optimistic_turn_cost = 0.006

  [accounts.models.high]
  model = "grok-4.7"
  effort = "medium"
  role = "primary"
  optimistic_turn_cost = 0.003

  [accounts.models.medium]
  model = "composer-2.5"
  effort = "medium"
  role = "primary"
  optimistic_turn_cost = 0.0015

  [accounts.models.low]
  model = "composer-2.5"
  effort = "low"
  role = "overflow"
  optimistic_turn_cost = 0.0006

# ---------------------------------------------------------------------------
# 5. Antigravity Personal (dual Gemini + 3p buckets from \`agy usage --json\`)
# ---------------------------------------------------------------------------
[[accounts]]
id = "agy-personal"
cli = "agy"
overage_capable = false
collector = "agy-cli"
profile_dir = "~/.local/share/hungry-agents/profiles/agy-personal"

  [[accounts.windows]]
  id = "gemini-5h"
  kind = "rolling"
  duration_hours = 5
  target = 0.90
  hard_limit = 0.92
  pacing = "none"

  [[accounts.windows]]
  id = "gemini-weekly"
  kind = "rolling"
  duration_hours = 168
  target = 0.90
  hard_limit = 0.92
  pacing = "corridor"
  burst_allowance = 0.15

  [accounts.models.max]
  effort = "max"
  role = "primary"
  windows = ["gemini-5h", "gemini-weekly"]
  optimistic_turn_cost = 0.006

  [accounts.models.high]
  effort = "high"
  role = "primary"
  windows = ["gemini-5h", "gemini-weekly"]
  optimistic_turn_cost = 0.003

  [accounts.models.medium]
  effort = "medium"
  role = "primary"
  windows = ["gemini-5h", "gemini-weekly"]
  optimistic_turn_cost = 0.0015

  [accounts.models.low]
  effort = "low"
  role = "overflow"
  windows = ["gemini-5h", "gemini-weekly"]
  optimistic_turn_cost = 0.0005

# ---------------------------------------------------------------------------
# 6. Mac Studio Local Inference (OpenCode + oMLX Qwen3.5-122B-A10B)
#    Primary for \`low\`, zero-overage overflow for \`medium\`.
# ---------------------------------------------------------------------------
[[accounts]]
id = "mac-studio-opencode"
cli = "opencode"
overage_capable = false
max_concurrency = 2
collector = "local-http"
profile_dir = "~/.local/share/hungry-agents/profiles/mac-studio-opencode"
collector_options = { base_url = "http://mac-studio.local:11435" }

  [accounts.models.medium]
  model = "omlx/Qwen3.5-122B-A10B-4bit"
  role = "overflow"
  optimistic_turn_cost = 0.0

  [accounts.models.low]
  model = "omlx/Qwen3.5-122B-A10B-4bit"
  role = "primary"
  optimistic_turn_cost = 0.0
`;
}

export function writeStarterConfigIfMissing(
  paths: HungryPaths = resolveHungryPaths(),
  force = false,
): { path: string; created: boolean } {
  if (existsSync(paths.configFile) && !force) {
    return { path: paths.configFile, created: false };
  }
  mkdirSync(dirname(paths.configFile), { recursive: true });
  writeFileSync(paths.configFile, generateStarterConfigToml(), "utf8");
  return { path: paths.configFile, created: true };
}
