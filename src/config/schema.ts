import { whileHeld, writeFileAtomic } from "../files.js";
import { underLock } from "../state/file-lock.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { expandTilde, type HungryPaths, resolveHungryPaths, toSafeFileSlug } from "../paths.js";
import { configChoices, withConfigChoices } from "./choices.js";
import { chosenLimit, defaultHardLimit, harnessAccountDefaults, normalizeAccountId } from "./mutate.js";
import { normalizeOriginUrl } from "../project/origin.js";
import { normalizeTagArray, UNTAGGED_PROJECT_POLICIES } from "../project/scope.js";
import {
  type AccountSpec,
  CAPABILITY_TIERS,
  COLLECTOR_KINDS,
  type DefaultsConfig,
  EFFORT_LEVELS,
  HARNESS_IDS,
  type HarnessId,
  type HungryConfig,
  type ModelTierSpec,
  PERMISSION_MODES,
  FOLDER_TRUST_MODES,
  type ProjectOriginSpec,
  type WindowKind,
  type WindowSpec,
} from "../types.js";

class ConfigValidationError extends Error {
  override name = "ConfigValidationError";
}

const CONFIG_VERSION = 2;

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

  optionalChoice<T extends string>(key: string, choices: readonly T[], fallback?: T): T | undefined {
    return this.get(key) === undefined ? fallback : this.choice(key, choices);
  }

  fraction(key: string, fallback: number, opts?: { allowZero?: boolean; max?: number }): number {
    const value = this.get(key);
    return value === undefined ? fallback : expectFraction(value, `${this.name}.${key}`, opts);
  }

  number(key: string, fallback: number, isValid: (n: number) => boolean, rule: string): number {
    const value = Number(this.get(key) ?? fallback);
    return Number.isFinite(value) && isValid(value) ? value : this.fail(key, rule);
  }

  table(key: string, fallback = {}): Table {
    return new Table(this.get(key) ?? fallback, `${this.prefix}${key}`);
  }

  resolve<T extends object>(value: T): T {
    return withConfigChoices(value, this.#fields);
  }

  migrate(from: string, to?: string): void {
    const raw = this.#fields;
    if (to && !Object.hasOwn(raw, to) && Object.hasOwn(raw, from)) raw[to] = raw[from];
    delete raw[from];
  }

  entries(): [string, unknown][] {
    return Object.entries(this.#fields);
  }

  /** A list of tables, none sharing the same `idOf`. */
  tables<T>(
    key: string, parse: (item: Table) => T, idOf: (item: T) => string, duplicate: (id: string) => string, fallback = [] as unknown[],
  ): T[] {
    const list = this.get(key) ?? fallback;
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
  return t.resolve({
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
  });
}

function parseProject(t: Table): ProjectOriginSpec {
  const raw = t.requiredText("origin");
  const origin = normalizeOriginUrl(raw) ?? t.fail("origin", `could not be normalized (got "${raw}")`);
  return t.resolve({ origin, tags: t.tags() });
}

function parseAnchor(t: Table, kind: WindowKind): string | undefined {
  if (kind !== "calendar") return undefined;
  const anchor = t.get("anchor_iso");
  if (typeof anchor !== "string" || Number.isNaN(Date.parse(anchor))) {
    return t.fail("anchor_iso", 'must be a valid ISO-8601 timestamp when kind = "calendar"');
  }
  return anchor;
}

const STANDARD_WINDOW = { pacing: "none", hard_limit: 0.90, target: 1, duration_hours: Number.NaN } as const;

function parseWindow(t: Table, fallback: typeof STANDARD_WINDOW | WindowSpec = STANDARD_WINDOW): WindowSpec {
  const kind = t.choice("kind", ["rolling", "calendar"], "rolling");
  const pacing = t.choice("pacing", ["none", "corridor"], fallback.pacing);
  const anchor = parseAnchor(t, kind);
  const hardLimit = t.fraction("hard_limit", fallback.hard_limit);
  const target = t.fraction("target", Math.min(fallback.target, hardLimit));
  if (target > hardLimit) t.fail("target", `(${target}) cannot exceed hard_limit (${hardLimit})`);
  return t.resolve({
    id: t.requiredText("id"),
    kind,
    duration_hours: t.number("duration_hours", fallback.duration_hours, (n) => n > 0, "must be > 0"),
    anchor_iso: anchor,
    target,
    hard_limit: hardLimit,
    pacing,
    burst_allowance: t.fraction("burst_allowance", pacing === "corridor" ? 0.15 : 0.0, { allowZero: true }),
  });
}

function modelWindows(t: Table, windowIds: string[], fallback?: string[]): string[] | undefined {
  const windows = (t.get("windows") ?? fallback) as string[] | undefined;
  if (windows !== undefined && (!Array.isArray(windows) || windows.some((w) => typeof w !== "string"))) {
    t.fail("windows", "must be an array of window IDs");
  }
  const unknown = windows?.find((id) => !windowIds.includes(id));
  if (unknown !== undefined) t.fail("windows", `references unknown window "${unknown}"`);
  return windows;
}

function parseModelTier(t: Table, windowIds: string[], fallback?: ModelTierSpec): ModelTierSpec {
  return t.resolve({
    model: t.get("model") === undefined ? fallback?.model : t.text("model"),
    effort: t.optionalChoice("effort", EFFORT_LEVELS, fallback?.effort),
    role: t.choice("role", ["primary", "overflow"], fallback?.role ?? "primary"),
    windows: modelWindows(t, windowIds, fallback?.windows),
    optimistic_turn_cost: t.fraction("optimistic_turn_cost", fallback?.optimistic_turn_cost ?? 0.002, {
      allowZero: true, max: 0.5,
    }),
  });
}

function parseModels(t: Table, windows: WindowSpec[], fallback: AccountSpec["models"] = {}): AccountSpec["models"] {
  const models = t.table("models", Object.fromEntries(Object.keys(fallback).map((key) => [key, {}])));
  const windowIds = windows.map((w) => w.id);
  const specs: AccountSpec["models"] = {};
  for (const [key, raw] of models.entries()) {
    const tier = CAPABILITY_TIERS.find((known) => known === key);
    if (!tier) return t.fail("models", `has invalid tier "${key}" (expected ${CAPABILITY_TIERS.join(", ")})`);
    specs[tier] = parseModelTier(new Table(raw, `${t.name}.models.${tier}`), windowIds, fallback[tier]);
  }
  if (Object.keys(specs).length === 0) t.fail("models", "must define at least one capability tier");
  return specs;
}

function parseCollectorOptions(t: Table, baseUrl?: string): AccountSpec["collector_options"] {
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
  return options.resolve({
    base_url: optionText("base_url") ?? baseUrl,
    api_key: optionText("api_key"),
    bucket_group: optionText("bucket_group"),
    timeout_ms: typeof timeoutMs === "number" ? timeoutMs : undefined,
    binary: optionPath("binary"),
    auth_file: optionPath("auth_file"),
  });
}

function parseWindows(t: Table, id: string, includedOnly: boolean, fallback: WindowSpec[] = []): WindowSpec[] {
  const windows = t.tables(
    "windows",
    (item) => parseWindow(item, fallback.find(({ id }) => id === item.text("id"))),
    (w) => w.id,
    (windowId) => `Duplicate window id "${windowId}" on account "${id}"`,
    fallback.map(({ id }) => ({ id })),
  );
  if (includedOnly && windows.length === 0) {
    throw new ConfigValidationError(
      `${t.name} ("${id}") has included_only = true and must declare at least one quota window`,
    );
  }
  return windows;
}

function parseAccountLimits(t: Table, defaultConcurrency?: number) {
  return {
    max_overage_usd: t.get("max_overage_usd") == null
      ? null
      : t.number("max_overage_usd", 0, (n) => n >= 0, "must be a non-negative number or null"),
    max_concurrency: t.get("max_concurrency") === undefined
      ? defaultConcurrency
      : t.number("max_concurrency", 1, (n) => Number.isInteger(n) && n >= 1, "must be a positive integer"),
  };
}

function parseAccount(t: Table, paths: HungryPaths, defaults: DefaultsConfig): AccountSpec {
  const id = t.get("id");
  if (typeof id !== "string" || !/^[a-zA-Z0-9:._-]+$/.test(id)) {
    return t.fail("id", "must match /^[a-zA-Z0-9:._-]+$/");
  }
  t.migrate("overage_capable", "included_only");
  const cli = t.choice("cli", HARNESS_IDS);
  const includedOnly = t.flag("included_only", false);
  const preset: Partial<ReturnType<typeof harnessAccountDefaults>> = t.get("use_harness_defaults") === true
    ? harnessAccountDefaults(cli, defaultHardLimit(includedOnly, defaults), t.get("collector"))
    : {};
  const windows = parseWindows(t, id, includedOnly, preset.windows);
  const env = t.table("env");
  const extraArgs = t.get("extra_args");
  return t.resolve({
    id,
    cli,
    enabled: t.flag("enabled", true),
    tags: t.tags(),
    included_only: includedOnly,
    ...parseAccountLimits(t, preset.max_concurrency),
    collector: t.choice("collector", COLLECTOR_KINDS, preset.collector),
    collector_options: parseCollectorOptions(t, preset.base_url),
    profile_dir: expandTilde(t.text("profile_dir") ?? join(paths.profilesDir, toSafeFileSlug(id))),
    env: env.resolve(Object.fromEntries(env.entries().map(([key, value]) => [key, expandTilde(String(value))]))),
    extra_args: Array.isArray(extraArgs) ? extraArgs.map(String) : [],
    permission_mode: t.optionalChoice("permission_mode", PERMISSION_MODES),
    folder_trust: t.optionalChoice("folder_trust", FOLDER_TRUST_MODES),
    windows,
    models: parseModels(t, windows, preset.models),
  });
}

function validateConfigObject(raw: unknown, paths: HungryPaths): HungryConfig {
  const root = new Table(raw, "config", "");
  const version = root.get("version") ?? 1;
  if (version !== 1 && version !== CONFIG_VERSION) throw new ConfigValidationError(`Unsupported config version: ${String(version)}`);
  root.migrate("model_patterns");
  root.migrate("ten_minute_probes");
  const defaults = parseDefaults(root.table("defaults"));
  return root.resolve({
    version: CONFIG_VERSION,
    defaults,
    accounts: root.tables(
      "accounts",
      (item) => parseAccount(item, paths, defaults),
      (a) => a.id,
      (id) => `Duplicate account id "${id}"`,
    ),
    projects: root.tables(
      "projects",
      parseProject,
      (p) => p.origin,
      (origin) => `Duplicate project origin "${origin}"`,
    ),
  });
}

export function createEmptyConfig(): HungryConfig {
  return validateConfigObject({}, resolveHungryPaths());
}

/** An account as it would load from these saved fields. */
export function accountFromFields(fields: Record<string, unknown>, paths: HungryPaths, defaults: DefaultsConfig): AccountSpec {
  return parseAccount(new Table(fields, "account"), paths, defaults);
}

export function createAccount(params: {
  cli: HarnessId;
  name?: string | undefined;
  includedOnly?: boolean | undefined;
  hardLimit?: number | undefined;
  model?: string | undefined;
  defaults: DefaultsConfig;
  paths?: HungryPaths;
}): AccountSpec {
  const { cli, defaults, hardLimit, model, paths = resolveHungryPaths() } = params;
  const raw = {
    id: normalizeAccountId(cli, params.name),
    cli,
    use_harness_defaults: true,
    included_only: cli === "opencode" ? undefined : params.includedOnly,
    windows: chosenLimit(cli, hardLimit),
    models: model === undefined || (cli !== "cursor" && cli !== "opencode") ? undefined
      : Object.fromEntries(Object.keys(harnessAccountDefaults(cli, 0).models).map((tier) => [tier, { model }])),
  };
  return accountFromFields(raw, paths, defaults);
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

function writeConfig(config: HungryConfig, paths: HungryPaths): HungryConfig {
  const { version, ...fields } = configChoices(config) as Record<string, unknown>;
  const choices = { version: CONFIG_VERSION, ...fields };
  const effective = validateConfigObject(choices, paths);
  const header =
    "# hungry-agents configuration (managed via CLI: `hungry-agents login`, `hungry-agents config`, `hungry-agents account`)";
  writeFileAtomic(paths.configFile, `${header}\n${stringifyToml(choices)}\n`);
  return effective;
}

export function saveConfig(config: HungryConfig, paths: HungryPaths = resolveHungryPaths()): HungryConfig {
  return underLock(paths.configFile, () => writeConfig(config, paths));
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
