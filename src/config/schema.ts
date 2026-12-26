import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import {
  expandTilde,
  HungryPaths,
  resolveHungryPaths,
  toSafeFileSlug,
} from "../paths.js";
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
  ProjectOriginSpec,
  TierRole,
  UntaggedProjectPolicy,
  WindowKind,
  WindowPacing,
  WindowSpec,
  PermissionMode,
} from "../types.js";
import { isPermissionMode } from "../harness/permissions.js";
import { isUntaggedProjectPolicy, normalizeTagArray } from "../project/scope.js";
import { normalizeOriginUrl } from "../project/origin.js";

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
  cache_ttl_sec: 300,
  max_cache_stickiness_bonus: 0.25,
  auto_discover_windows: true,
  allow_git_commit_no_verify: false,
  permission_mode: "bypass",
  untagged_project_policy: "untagged_accounts_only",
  tagged_projects_require_tagged_accounts: false,
};

function expectRecord(val: unknown, ctx: string): Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    throw new ConfigValidationError(`${ctx} must be a table/object`);
  }
  return val as Record<string, unknown>;
}

export function expectFraction(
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

  const cacheTtlSec =
    obj.cache_ttl_sec !== undefined
      ? Number(obj.cache_ttl_sec)
      : DEFAULT_CONFIG_VALUES.cache_ttl_sec;
  if (!Number.isFinite(cacheTtlSec) || cacheTtlSec < 0) {
    throw new ConfigValidationError(`defaults.cache_ttl_sec must be >= 0`);
  }

  const maxCacheBonus =
    obj.max_cache_stickiness_bonus !== undefined
      ? expectFraction(
          obj.max_cache_stickiness_bonus,
          "defaults.max_cache_stickiness_bonus",
          { allowZero: true, max: 2.0 },
        )
      : DEFAULT_CONFIG_VALUES.max_cache_stickiness_bonus;

  return {
    default_tier: defaultTier,
    warn_watermark: warn,
    fuse_watermark: fuse,
    hard_abort_watermark: hardAbort,
    wrap_up_grace_calls: graceCalls,
    probe_interval_sec: probeInterval,
    max_probe_staleness_sec: maxStaleness,
    cache_ttl_sec: cacheTtlSec,
    max_cache_stickiness_bonus: maxCacheBonus,
    auto_discover_windows:
      obj.auto_discover_windows === undefined
        ? DEFAULT_CONFIG_VALUES.auto_discover_windows
        : Boolean(obj.auto_discover_windows),
    allow_git_commit_no_verify: Boolean(
      obj.allow_git_commit_no_verify ??
        DEFAULT_CONFIG_VALUES.allow_git_commit_no_verify,
    ),
    permission_mode:
      parsePermissionMode(obj.permission_mode, "defaults.permission_mode") ??
      DEFAULT_CONFIG_VALUES.permission_mode,
    untagged_project_policy: parseUntaggedProjectPolicy(
      obj.untagged_project_policy,
    ),
    tagged_projects_require_tagged_accounts:
      obj.tagged_projects_require_tagged_accounts === undefined
        ? DEFAULT_CONFIG_VALUES.tagged_projects_require_tagged_accounts
        : Boolean(obj.tagged_projects_require_tagged_accounts),
  };
}

function parsePermissionMode(raw: unknown, ctx: string): PermissionMode | undefined {
  if (raw === undefined) return undefined;
  if (!isPermissionMode(raw)) {
    throw new ConfigValidationError(`${ctx} must be bypass or prompt`);
  }
  return raw;
}

function parseUntaggedProjectPolicy(raw: unknown): UntaggedProjectPolicy {
  if (raw === undefined) {
    return DEFAULT_CONFIG_VALUES.untagged_project_policy;
  }
  const val = String(raw).trim();
  if (!isUntaggedProjectPolicy(val)) {
    throw new ConfigValidationError(
      `defaults.untagged_project_policy must be one of untagged_accounts_only, allow_all, deny`,
    );
  }
  return val;
}

function parseTagField(raw: unknown): string[] {
  return normalizeTagArray(Array.isArray(raw) ? raw.map((t) => String(t)) : []);
}

function parseProjects(raw: unknown): ProjectOriginSpec[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ConfigValidationError(`config.projects must be an array`);
  }
  const seen = new Set<string>();
  return raw.map((item, idx) => {
    const ctx = `projects[${idx}]`;
    const obj = expectRecord(item, ctx);
    if (typeof obj.origin !== "string" || obj.origin.trim() === "") {
      throw new ConfigValidationError(`${ctx}.origin must be a non-empty string`);
    }
    const origin = normalizeOriginUrl(obj.origin);
    if (!origin) {
      throw new ConfigValidationError(
        `${ctx}.origin could not be normalized (got "${obj.origin}")`,
      );
    }
    if (seen.has(origin)) {
      throw new ConfigValidationError(`Duplicate project origin "${origin}"`);
    }
    seen.add(origin);
    return { origin, tags: parseTagField(obj.tags) };
  });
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
    if (
      typeof obj.anchor_iso !== "string" ||
      Number.isNaN(Date.parse(obj.anchor_iso))
    ) {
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
    if (
      !Array.isArray(obj.windows) ||
      obj.windows.some((w) => typeof w !== "string")
    ) {
      throw new ConfigValidationError(
        `${ctx}.windows must be an array of window IDs`,
      );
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
    model:
      typeof obj.model === "string" && obj.model.trim() !== ""
        ? obj.model.trim()
        : undefined,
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
    throw new ConfigValidationError(
      `Unsupported config version: ${String(version)}`,
    );
  }

  const defaults = parseDefaults(root.defaults);
  const rawAccounts = root.accounts === undefined ? [] : root.accounts;
  if (!Array.isArray(rawAccounts)) {
    throw new ConfigValidationError(`config.accounts must be an array`);
  }

  const seenAccountIds = new Set<string>();
  const accounts: AccountSpec[] = rawAccounts.map((item, idx) => {
    const ctx = `accounts[${idx}]`;
    const obj = expectRecord(item, ctx);
    if (typeof obj.id !== "string" || !/^[a-zA-Z0-9:._-]+$/.test(obj.id)) {
      throw new ConfigValidationError(
        `${ctx}.id must match /^[a-zA-Z0-9:._-]+$/`,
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

    // Legacy `overage_capable` keeps the same polarity and migrates on next save.
    const includedOnly = Boolean(obj.included_only ?? obj.overage_capable ?? false);
    if (includedOnly && windows.length === 0) {
      throw new ConfigValidationError(
        `${ctx} ("${obj.id}") has included_only = true and must declare at least one quota window`,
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

    const rawEnv =
      obj.env !== undefined ? expectRecord(obj.env, `${ctx}.env`) : {};
    const envMap: Record<string, string> = {};
    for (const [ek, ev] of Object.entries(rawEnv)) {
      envMap[ek] = expandTilde(String(ev));
    }

    const profileDir =
      typeof obj.profile_dir === "string" && obj.profile_dir.trim() !== ""
        ? expandTilde(obj.profile_dir.trim())
        : join(paths.profilesDir, toSafeFileSlug(obj.id));

    let maxOverageUsd: number | null = null;
    if (obj.max_overage_usd !== undefined && obj.max_overage_usd !== null) {
      const raw = Number(obj.max_overage_usd);
      if (!Number.isFinite(raw) || raw < 0) {
        throw new ConfigValidationError(
          `${ctx}.max_overage_usd must be a non-negative number or null`,
        );
      }
      maxOverageUsd = raw;
    }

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

    const tags = parseTagField(obj.tags);

    return {
      id: obj.id,
      cli,
      enabled: obj.enabled === undefined ? true : Boolean(obj.enabled),
      tags,
      included_only: includedOnly,
      max_overage_usd: maxOverageUsd,
      max_concurrency: maxConcurrency,
      collector,
      collector_options: {
        base_url:
          typeof rawCollectorOpts.base_url === "string"
            ? rawCollectorOpts.base_url
            : undefined,
        api_key:
          typeof rawCollectorOpts.api_key === "string"
            ? rawCollectorOpts.api_key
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
        auth_file:
          typeof rawCollectorOpts.auth_file === "string"
            ? expandTilde(rawCollectorOpts.auth_file)
            : undefined,
      },
      profile_dir: profileDir,
      env: envMap,
      extra_args: extraArgs,
      permission_mode: parsePermissionMode(obj.permission_mode, `${ctx}.permission_mode`),
      windows,
      models,
    };
  });

  const projects = parseProjects(root.projects);

  return {
    version: 1,
    defaults,
    accounts,
    projects,
  };
}

export function createEmptyConfig(): HungryConfig {
  return {
    version: 1,
    defaults: { ...DEFAULT_CONFIG_VALUES },
    accounts: [],
    projects: [],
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
    return createEmptyConfig();
  }
  const raw = readFileSync(paths.configFile, "utf8");
  return loadConfigFromTomlString(raw, paths);
}

function stripUndefinedDeep(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(stripUndefinedDeep);
  }
  if (typeof val === "object" && val !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out;
  }
  return val;
}

export function saveConfig(
  config: HungryConfig,
  paths: HungryPaths = resolveHungryPaths(),
): void {
  const validated = validateConfigObject(stripUndefinedDeep(config), paths);
  mkdirSync(dirname(paths.configFile), { recursive: true });
  const header =
    `# hungry-agents configuration (managed via CLI: \`hungry-agents login\`, \`hungry-agents config\`, \`hungry-agents account\`)\n`;
  const body = stringifyToml(
    stripUndefinedDeep(validated) as Record<string, unknown>,
  );
  const tmpPath = `${paths.configFile}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${header}${body}\n`, "utf8");
  renameSync(tmpPath, paths.configFile);
}

export function writeEmptyConfigIfMissing(
  paths: HungryPaths = resolveHungryPaths(),
  force = false,
): { path: string; created: boolean } {
  if (existsSync(paths.configFile) && !force) {
    return { path: paths.configFile, created: false };
  }
  saveConfig(createEmptyConfig(), paths);
  return { path: paths.configFile, created: true };
}
