import { whileHeld, writeFileAtomic } from "../files.js";
import { underLock } from "../state/file-lock.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { expandTilde, type HungryPaths, resolveHungryPaths, toSafeFileSlug } from "../paths.js";
import { replaceOldDefaultModels } from "./mutate.js";
import { normalizeOriginUrl } from "../project/origin.js";
import { normalizeTagArray, UNTAGGED_PROJECT_POLICIES } from "../project/scope.js";
import {
  type AccountSpec,
  CAPABILITY_TIERS,
  COLLECTOR_KINDS,
  type DefaultsConfig,
  EFFORT_LEVELS,
  HARNESS_IDS,
  type HungryConfig,
  type ModelTierSpec,
  PERMISSION_MODES,
  FOLDER_TRUST_MODES,
  type ProjectOriginSpec,
  type WindowSpec,
} from "../types.js";

class ConfigValidationError extends Error {
  override name = "ConfigValidationError";
}

const DEFAULT_CONFIG_VALUES: DefaultsConfig = {
  default_tier: "medium",
  warn_watermark: 0.85,
  rollover_watermark: 0.90,
  hard_abort_watermark: 0.93,
  wrap_up_grace_calls: 4,
  probe_interval_sec: 600,
  max_probe_staleness_sec: 600,
  cache_ttl_sec: 300,
  max_cache_stickiness_bonus: 0.25,
  auto_discover_windows: true,
  allow_git_commit_no_verify: false,
  permission_mode: "bypass",
  folder_trust: "trust",
  untagged_project_policy: "untagged_accounts_only",
  tagged_projects_require_tagged_accounts: false,
};

function expectFraction(
  val: unknown,
  ctx: string,
  { allowZero = false, max = 1.0 }: { allowZero?: boolean; max?: number } = {},
): number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new ConfigValidationError(`${ctx} must be a finite number`);
  }
  if (allowZero ? val < 0 : val <= 0) {
    throw new ConfigValidationError(`${ctx} must be ${allowZero ? ">=" : ">"} 0 (got ${val})`);
  }
  if (val > max) throw new ConfigValidationError(`${ctx} must be <= ${max} (got ${val})`);
  return val;
}

/** Reads one TOML table, naming the field in every error. */
class Table {
  readonly #fields: Record<string, unknown>;

  constructor(
    raw: unknown,
    readonly name: string,
    /** Put before field names in errors; the top level has none. */
    readonly prefix = `${name}.`,
  ) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new ConfigValidationError(`${name} must be a table/object`);
    }
    this.#fields = raw as Record<string, unknown>;
  }

  get(key: string): unknown {
    return this.#fields[key];
  }

  fail(key: string, problem: string): never {
    throw new ConfigValidationError(`${this.name}.${key} ${problem}`);
  }

  /** Trimmed text; undefined when absent, blank or not text. */
  text(key: string): string | undefined {
    const value = this.get(key);
    return (typeof value === "string" && value.trim()) || undefined;
  }

  requiredText(key: string): string {
    return this.text(key) ?? this.fail(key, "must be a non-empty string");
  }

  flag(key: string, fallback: boolean): boolean {
    return Boolean(this.get(key) ?? fallback);
  }

  choice<T extends string>(key: string, choices: readonly T[], fallback?: T): T {
    const value = (this.get(key) ?? fallback) as T;
    return choices.includes(value) ? value : this.fail(key, `must be one of ${choices.join(", ")}`);
  }

  fraction(key: string, fallback: number, opts?: { allowZero?: boolean; max?: number }): number {
    const value = this.get(key);
    return value === undefined ? fallback : expectFraction(value, `${this.name}.${key}`, opts);
  }

  number(key: string, fallback: number, isValid: (n: number) => boolean, rule: string): number {
    const value = Number(this.get(key) ?? fallback);
    return Number.isFinite(value) && isValid(value) ? value : this.fail(key, rule);
  }

  table(key: string): Table {
    return new Table(this.get(key) ?? {}, `${this.prefix}${key}`);
  }

  entries(): [string, unknown][] {
    return Object.entries(this.#fields);
  }

  /** A list of tables, none sharing the same `idOf`. */
  tables<T>(key: string, parse: (item: Table) => T, idOf: (item: T) => string, duplicate: (id: string) => string): T[] {
    const list = this.get(key) ?? [];
    if (!Array.isArray(list)) return this.fail(key, "must be an array");
    const seen = new Set<string>();
    return list.map((raw, i) => {
      const item = parse(new Table(raw, `${this.prefix}${key}[${i}]`));
      const id = idOf(item);
      if (seen.has(id)) throw new ConfigValidationError(duplicate(id));
      seen.add(id);
      return item;
    });
  }

  tags(): string[] {
    const tags = this.get("tags");
    return normalizeTagArray(Array.isArray(tags) ? tags.map(String) : []);
  }
}

function parseDefaults(t: Table): DefaultsConfig {
  const d = DEFAULT_CONFIG_VALUES;
  const warn = t.fraction("warn_watermark", d.warn_watermark);
  const rollover = t.fraction("rollover_watermark", d.rollover_watermark);
  const hardAbort = t.fraction("hard_abort_watermark", d.hard_abort_watermark);
  if (!(warn < rollover && rollover <= hardAbort)) {
    throw new ConfigValidationError(
      `Watermarks must satisfy warn_watermark (${warn}) < rollover_watermark (${rollover}) <= hard_abort_watermark (${hardAbort})`,
    );
  }
  const maxStaleness = t.number("max_probe_staleness_sec", d.max_probe_staleness_sec, (n) => n >= 10, "must be >= 10");
  return {
    default_tier: t.choice("default_tier", CAPABILITY_TIERS, d.default_tier),
    warn_watermark: warn,
    rollover_watermark: rollover,
    hard_abort_watermark: hardAbort,
    wrap_up_grace_calls: t.number(
      "wrap_up_grace_calls",
      d.wrap_up_grace_calls,
      (n) => Number.isInteger(n) && n >= 0 && n <= 20,
      "must be an integer in [0, 20]",
    ),
    probe_interval_sec: t.number(
      "probe_interval_sec",
      Math.min(d.probe_interval_sec, maxStaleness),
      (n) => n >= 10 && n <= maxStaleness,
      `must be from 10 to max_probe_staleness_sec (${maxStaleness})`,
    ),
    max_probe_staleness_sec: maxStaleness,
    cache_ttl_sec: t.number("cache_ttl_sec", d.cache_ttl_sec, (n) => n >= 0, "must be >= 0"),
    max_cache_stickiness_bonus: t.fraction("max_cache_stickiness_bonus", d.max_cache_stickiness_bonus, {
      allowZero: true,
      max: 2.0,
    }),
    auto_discover_windows: t.flag("auto_discover_windows", d.auto_discover_windows),
    allow_git_commit_no_verify: t.flag("allow_git_commit_no_verify", d.allow_git_commit_no_verify),
    permission_mode: t.choice("permission_mode", PERMISSION_MODES, d.permission_mode),
    folder_trust: t.choice("folder_trust", FOLDER_TRUST_MODES, d.folder_trust),
    untagged_project_policy: t.choice(
      "untagged_project_policy",
      UNTAGGED_PROJECT_POLICIES,
      d.untagged_project_policy,
    ),
    tagged_projects_require_tagged_accounts: t.flag(
      "tagged_projects_require_tagged_accounts",
      d.tagged_projects_require_tagged_accounts,
    ),
  };
}

function parseProject(t: Table): ProjectOriginSpec {
  const raw = t.requiredText("origin");
  const origin = normalizeOriginUrl(raw) ?? t.fail("origin", `could not be normalized (got "${raw}")`);
  return { origin, tags: t.tags() };
}

function parseWindow(t: Table): WindowSpec {
  const kind = t.choice("kind", ["rolling", "calendar"], "rolling");
  const pacing = t.choice("pacing", ["none", "corridor"], "none");
  const anchor = t.get("anchor_iso");
  if (kind === "calendar" && (typeof anchor !== "string" || Number.isNaN(Date.parse(anchor)))) {
    t.fail("anchor_iso", 'must be a valid ISO-8601 timestamp when kind = "calendar"');
  }
  const hardLimit = t.fraction("hard_limit", 0.90);
  const target = t.fraction("target", hardLimit);
  if (target > hardLimit) t.fail("target", `(${target}) cannot exceed hard_limit (${hardLimit})`);
  return {
    id: t.requiredText("id"),
    kind,
    duration_hours: t.number("duration_hours", Number.NaN, (n) => n > 0, "must be > 0"),
    anchor_iso: kind === "calendar" ? (anchor as string) : undefined,
    target,
    hard_limit: hardLimit,
    pacing,
    burst_allowance: t.fraction("burst_allowance", pacing === "corridor" ? 0.15 : 0.0, { allowZero: true }),
  };
}

function parseModelTier(t: Table, windowIds: string[]): ModelTierSpec {
  const windows = t.get("windows") as string[] | undefined;
  if (windows !== undefined && (!Array.isArray(windows) || windows.some((w) => typeof w !== "string"))) {
    t.fail("windows", "must be an array of window IDs");
  }
  const unknown = windows?.find((id) => !windowIds.includes(id));
  if (unknown !== undefined) t.fail("windows", `references unknown window "${unknown}"`);
  return {
    model: t.text("model"),
    effort: t.get("effort") === undefined ? undefined : t.choice("effort", EFFORT_LEVELS),
    role: t.choice("role", ["primary", "overflow"], "primary"),
    windows,
    optimistic_turn_cost: t.fraction("optimistic_turn_cost", 0.002, { allowZero: true, max: 0.5 }),
  };
}

function parseAccount(t: Table, paths: HungryPaths): AccountSpec {
  const id = t.get("id");
  if (typeof id !== "string" || !/^[a-zA-Z0-9:._-]+$/.test(id)) {
    return t.fail("id", "must match /^[a-zA-Z0-9:._-]+$/");
  }
  const windows = t.tables(
    "windows",
    parseWindow,
    (w) => w.id,
    (windowId) => `Duplicate window id "${windowId}" on account "${id}"`,
  );
  // Legacy `overage_capable` keeps the same polarity and migrates on next save.
  const includedOnly = Boolean(t.get("included_only") ?? t.get("overage_capable"));
  if (includedOnly && windows.length === 0) {
    throw new ConfigValidationError(
      `${t.name} ("${id}") has included_only = true and must declare at least one quota window`,
    );
  }

  const windowIds = windows.map((w) => w.id);
  const models: AccountSpec["models"] = {};
  for (const [key, raw] of t.table("models").entries()) {
    const tier = CAPABILITY_TIERS.find((known) => known === key);
    if (!tier) t.fail("models", `has invalid tier "${key}" (expected ${CAPABILITY_TIERS.join(", ")})`);
    else models[tier] = parseModelTier(new Table(raw, `${t.name}.models.${tier}`), windowIds);
  }
  if (Object.keys(models).length === 0) {
    throw new ConfigValidationError(`${t.name} ("${id}") must define at least one capability tier in models`);
  }

  const options = t.table("collector_options");
  const optionText = (key: string) => {
    const value = options.get(key);
    return typeof value === "string" ? value : undefined;
  };
  const optionPath = (key: string) => {
    const value = optionText(key);
    return value === undefined ? undefined : expandTilde(value);
  };
  const timeoutMs = options.get("timeout_ms");
  const extraArgs = t.get("extra_args");
  return {
    id,
    cli: t.choice("cli", HARNESS_IDS),
    enabled: t.flag("enabled", true),
    tags: t.tags(),
    included_only: includedOnly,
    max_overage_usd:
      t.get("max_overage_usd") == null
        ? null
        : t.number("max_overage_usd", 0, (n) => n >= 0, "must be a non-negative number or null"),
    max_concurrency:
      t.get("max_concurrency") === undefined
        ? undefined
        : t.number("max_concurrency", 1, (n) => Number.isInteger(n) && n >= 1, "must be a positive integer"),
    collector: t.choice("collector", COLLECTOR_KINDS),
    collector_options: {
      base_url: optionText("base_url"),
      api_key: optionText("api_key"),
      bucket_group: optionText("bucket_group"),
      timeout_ms: typeof timeoutMs === "number" ? timeoutMs : undefined,
      binary: optionPath("binary"),
      auth_file: optionPath("auth_file"),
    },
    profile_dir: expandTilde(t.text("profile_dir") ?? join(paths.profilesDir, toSafeFileSlug(id))),
    env: Object.fromEntries(t.table("env").entries().map(([key, value]) => [key, expandTilde(String(value))])),
    extra_args: Array.isArray(extraArgs) ? extraArgs.map(String) : [],
    permission_mode:
      t.get("permission_mode") === undefined ? undefined : t.choice("permission_mode", PERMISSION_MODES),
    folder_trust: t.get("folder_trust") === undefined ? undefined : t.choice("folder_trust", FOLDER_TRUST_MODES),
    windows,
    models,
  };
}

function validateConfigObject(raw: unknown, paths: HungryPaths = resolveHungryPaths()): HungryConfig {
  const root = new Table(raw, "config", "");
  const version = root.get("version") ?? 1;
  if (version !== 1) throw new ConfigValidationError(`Unsupported config version: ${String(version)}`);
  return {
    version: 1,
    defaults: parseDefaults(root.table("defaults")),
    accounts: root.tables(
      "accounts",
      (item) => parseAccount(item, paths),
      (a) => a.id,
      (id) => `Duplicate account id "${id}"`,
    ),
    projects: root.tables(
      "projects",
      parseProject,
      (p) => p.origin,
      (origin) => `Duplicate project origin "${origin}"`,
    ),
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

/** Without a mark, the file was saved with the defaults from before that change. */
const DEFAULTS_MARKS = { model_patterns: true, ten_minute_probes: true };

type SavedConfig = { [mark in keyof typeof DEFAULTS_MARKS]?: unknown } & { defaults?: { probe_interval_sec?: unknown } };

/** The default that every save once copied into config.toml. */
const OLD_PROBE_INTERVAL_SEC = 180;

export function loadConfigFromTomlString(
  tomlText: string,
  paths: HungryPaths = resolveHungryPaths(),
): HungryConfig {
  let parsed: SavedConfig;
  try {
    parsed = parseToml(tomlText);
  } catch (err) {
    throw new ConfigValidationError(
      `Invalid TOML syntax: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const { defaults } = parsed;
  if (parsed.ten_minute_probes !== true && defaults?.probe_interval_sec === OLD_PROBE_INTERVAL_SEC) {
    delete defaults.probe_interval_sec;
  }
  const config = validateConfigObject(parsed, paths);
  if (parsed.model_patterns !== true) replaceOldDefaultModels(config.accounts);
  return config;
}

export function loadConfig(paths: HungryPaths = resolveHungryPaths()): HungryConfig {
  if (!existsSync(paths.configFile)) return createEmptyConfig();
  return loadConfigFromTomlString(whileHeld(() => readFileSync(paths.configFile, "utf8")), paths);
}

/**
 * Reads the config into `config` again, so that a long wait sees accounts added or
 * changed since. A file that cannot be read is said once, and the last one stands.
 */
export function configRefresher(config: HungryConfig, paths: HungryPaths, log: (line: string) => void) {
  let failing = false;
  return (): HungryConfig => {
    try {
      if (!existsSync(paths.configFile)) throw new Error(`${paths.configFile} is missing`);
      Object.assign(config, loadConfig(paths));
      failing = false;
    } catch (err) {
      if (!failing) log(`Keeping the config read earlier: ${err instanceof Error ? err.message : String(err)}`);
      failing = true;
    }
    return config;
  };
}

/** TOML has no undefined, so drop those keys. NaN stays, for validation to refuse. */
function withoutUndefined(value: unknown): Record<string, unknown> {
  const keepNaN = (_key: string, v: unknown) => (Number.isNaN(v) ? "NaN" : v);
  return JSON.parse(JSON.stringify(value, keepNaN)) as Record<string, unknown>;
}

function writeConfig(config: HungryConfig, paths: HungryPaths): void {
  const validated = validateConfigObject(withoutUndefined(config), paths);
  const header =
    "# hungry-agents configuration (managed via CLI: `hungry-agents login`, `hungry-agents config`, `hungry-agents account`)";
  writeFileAtomic(paths.configFile, `${header}\n${stringifyToml({ ...DEFAULTS_MARKS, ...withoutUndefined(validated) })}\n`);
}

export function saveConfig(config: HungryConfig, paths: HungryPaths = resolveHungryPaths()): void {
  underLock(paths.configFile, () => writeConfig(config, paths));
}

/** Changes the config as it is on disk now, for a caller that read it a while ago. */
export function updateConfig(paths: HungryPaths, change: (config: HungryConfig) => void): void {
  underLock(paths.configFile, () => {
    const config = loadConfig(paths);
    change(config);
    writeConfig(config, paths);
  });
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
