import { hasConfigChoice } from "../../config/choices.js";
import { buildDefaultWindowSpec, parseDurationHours, parseFlexibleFraction } from "../../config/mutate.js";
import { saveConfig } from "../../config/schema.js";
import { parseTagList, UNTAGGED_PROJECT_POLICIES } from "../../project/scope.js";
import type { AccountSpec, DefaultsConfig, ModelTierSpec, TierRole, WindowKind, WindowPacing } from "../../types.js";
import { CAPABILITY_TIERS, FOLDER_TRUST_MODES, PERMISSION_MODES } from "../../types.js";
import {
  type Command,
  command,
  flag,
  JSON_FLAG,
  option,
  type OptionValues,
  parseChoice,
  ROUTING_OPTIONS,
  say,
  sayJson,
} from "../command.js";
import { requireAccount } from "../errors.js";
import { pct } from "../terminal.js";

/** Account limits that `login` and `account set` both take. */
export const LIMIT_OPTIONS = {
  "no-overage": flag("Refuse paid overflow"),
  "allow-overage": flag("Allow paid overflow"),
  "max-overage": option("<usd>", "Cap paid overflow; 0 means included quota only"),
  tags: option("<work,personal>", "Which projects may use this account"),
  concurrency: option("<n>", "Most sessions at once"),
  url: option("<http-url>", "Endpoint (opencode)"),
};

export function applyLimits(account: AccountSpec, values: OptionValues<typeof LIMIT_OPTIONS>): void {
  const maxOverage = values["max-overage"];
  if (values["no-overage"] && values["allow-overage"]) {
    throw new Error("Cannot pass both --no-overage and --allow-overage");
  }
  if (values["no-overage"] && maxOverage !== undefined) {
    throw new Error("Cannot pass both --no-overage and --max-overage; --max-overage 0 means included-quota-only");
  }
  if (values["no-overage"]) account.included_only = true;
  if (values["allow-overage"]) account.included_only = false;
  if (maxOverage !== undefined) {
    const usd = Number(maxOverage.trim().replace(/^\$/, ""));
    if (!Number.isFinite(usd) || usd < 0) throw new Error("--max-overage must be a non-negative dollar amount");
    account.max_overage_usd = usd === 0 ? null : usd;
    account.included_only = usd === 0;
  }
  if (values.tags !== undefined) account.tags = parseTagList(values.tags);
  if (values.concurrency !== undefined) account.max_concurrency = Number(values.concurrency);
  if (values.url !== undefined) account.collector_options.base_url = values.url;
}

function parseBool(value: string, key: string): boolean {
  const lower = value.trim().toLowerCase();
  if (["true", "1", "on", "yes"].includes(lower)) return true;
  if (["false", "0", "off", "no"].includes(lower)) return false;
  throw new Error(`Invalid boolean "${value}" for ${key} (use on/off or true/false)`);
}

const parsePolicy = (value: string, key: string) => parseChoice(value, UNTAGGED_PROJECT_POLICIES, key);

type PolicySetting = {
  [F in keyof DefaultsConfig]: [field: F, parse: (value: string, key: string) => DefaultsConfig[F]];
}[keyof DefaultsConfig];

const POLICY: Record<string, PolicySetting> = {
  "warn-at": ["warn_watermark", parseFlexibleFraction],
  "rollover-at": ["rollover_watermark", parseFlexibleFraction],
  "abort-at": ["hard_abort_watermark", parseFlexibleFraction],
  "grace-calls": ["wrap_up_grace_calls", Number],
  "default-tier": ["default_tier", (value) => parseChoice(value, CAPABILITY_TIERS, "--tier")],
  "probe-interval": ["probe_interval_sec", Number],
  "max-staleness": ["max_probe_staleness_sec", Number],
  "cache-ttl": ["cache_ttl_sec", Number],
  "cache-bonus": ["max_cache_stickiness_bonus", Number],
  "auto-discover-windows": ["auto_discover_windows", parseBool],
  "allow-no-verify": ["allow_git_commit_no_verify", parseBool],
  permissions: ["permission_mode", (value, key) => parseChoice(value, PERMISSION_MODES, key)],
  "folder-trust": ["folder_trust", (value, key) => parseChoice(value, FOLDER_TRUST_MODES, key)],
  "untagged-project-policy": ["untagged_project_policy", parsePolicy],
  "tagged-projects-require-tagged-accounts": ["tagged_projects_require_tagged_accounts", parseBool],
};

function applyWindowLimits(
  account: AccountSpec,
  values: { "hard-limit"?: string; target?: string; burst?: string },
): void {
  if (values["hard-limit"] !== undefined) {
    const limit = parseFlexibleFraction(values["hard-limit"], "--hard-limit");
    for (const w of account.windows) {
      w.hard_limit = limit;
      if (w.target > limit && hasConfigChoice(w, "target")) w.target = limit;
    }
  }
  if (values.target !== undefined) {
    const target = parseFlexibleFraction(values.target, "--target");
    for (const w of account.windows) w.target = target;
  }
  if (values.burst !== undefined) {
    const burst = parseFlexibleFraction(values.burst, "--burst");
    for (const w of account.windows) if (w.pacing === "corridor") w.burst_allowance = burst;
  }
}

const showConfig = command({
  summary: "Print effective defaults, accounts and paths as JSON",
  usage: ["config show"],
  options: JSON_FLAG,
  examples: ["config show"],
  run: ({ paths, config }) => sayJson({ paths, config }),
});

export const ACCOUNT_COMMANDS: Record<string, Command> = {
  config: {
    ...showConfig,
    summary: "Show or change global policy",
    usage: ["config [show]", "config set <key> <value>"],
    examples: ["config show", "config set default-tier high"],
  },
  "config show": showConfig,

  "config set": command({
    summary: "Set a global policy value",
    usage: ["config set <key> <value>"],
    notes: [
      "Keys:",
      ...Object.keys(POLICY).map((key) => `  ${key}`),
      "probe-interval: seconds between quota refreshes while a session works (default 600).",
      "      Once a window is above 75% used, 180 at most.",
      "permissions bypass (default): harnesses run tools without asking.",
      "permissions prompt: each harness keeps its own checks. To set one account,",
      '      add permission_mode = "prompt" to its entry in config.toml.',
      "folder-trust trust (default): no \"trust this folder?\" dialog in a new folder.",
      "folder-trust prompt: each harness asks. A folder's own hooks and MCP servers",
      '      then wait for your yes. One account: folder_trust = "prompt".',
    ],
    examples: ["config set warn-at 80%", "config set permissions prompt", "config set untagged-project-policy allow_all"],
    positionals: true,
    run({ paths, config, required }) {
      const key = required(0);
      const value = required(1);
      const setting = POLICY[key] ?? Object.values(POLICY).find(([field]) => field === key);
      if (!setting) throw new Error(`Unknown config key "${key}". Supported: ${Object.keys(POLICY).join(", ")}`);
      const [field, parse] = setting;
      Object.assign(config.defaults, { [field]: parse(value, key) });
      saveConfig(config, paths);
      say(`Updated defaults.${key} -> ${value}`);
    },
  }),

  account: command({
    summary: "Change one account",
    usage: [
      "account set <account> [options]",
      "account window <account> <window-id> [options]",
      "account model <account> --tier <t> [options]",
    ],
    examples: ["account set claude:work --tags work", "account model claude:work --tier high --effort high"],
  }),

  "account set": command({
    summary: "Enable, tag or limit an account",
    usage: ["account set <account> [options]"],
    options: {
      enable: flag(),
      disable: flag(),
      ...LIMIT_OPTIONS,
      "hard-limit": option("<pct>", "Applies to every window"),
      target: option("<pct>", "Applies to every window"),
      burst: option("<pct>", "Applies to paced windows"),
    },
    examples: ["account set claude:work --tags work --no-overage", "account set grok:personal --disable"],
    positionals: true,
    run({ paths, config, values, required }) {
      const account = requireAccount(config.accounts, required(0));
      if (values.enable) account.enabled = true;
      if (values.disable) account.enabled = false;
      applyLimits(account, values);
      applyWindowLimits(account, values);
      saveConfig(config, paths);
      say(`Updated account "${account.id}".`);
    },
  }),

  "account window": command({
    summary: "Add, change or remove a quota window",
    usage: ["account window <account> <window-id> [options]"],
    options: {
      duration: option("<5h|7d>"),
      pacing: option("<none|corridor>"),
      target: option("<pct>"),
      "hard-limit": option("<pct>"),
      burst: option("<pct>"),
      kind: option("<rolling|calendar>"),
      anchor: option("<iso-time>"),
      rm: flag("Remove the window"),
    },
    examples: [
      "account window claude:work 7d --pacing corridor --target 90%",
      "account window claude:work 5h --rm",
    ],
    positionals: true,
    run({ paths, config, values, required }) {
      const windowId = required(1);
      const account = requireAccount(config.accounts, required(0));
      if (values.rm) {
        account.windows = account.windows.filter((w) => w.id !== windowId);
        saveConfig(config, paths);
        return say(`Removed window "${windowId}" from "${account.id}".`);
      }
      const duration = values.duration && parseDurationHours(values.duration, "--duration");
      let window = account.windows.find((w) => w.id === windowId);
      if (!window) {
        const hours = duration || (windowId.includes("5h") ? 5 : 168);
        window = buildDefaultWindowSpec(windowId, hours, config.defaults.rollover_watermark);
        account.windows.push(window);
      }
      if (duration) window.duration_hours = duration;
      if (values.kind !== undefined) window.kind = values.kind as WindowKind;
      if (values.anchor !== undefined) window.anchor_iso = values.anchor;
      if (values.pacing !== undefined) window.pacing = values.pacing as WindowPacing;
      if (values["hard-limit"]) window.hard_limit = parseFlexibleFraction(values["hard-limit"], "--hard-limit");
      if (values.target) window.target = parseFlexibleFraction(values.target, "--target");
      if (values.burst) window.burst_allowance = parseFlexibleFraction(values.burst, "--burst");
      const saved = saveConfig(config, paths);
      const effective = requireAccount(saved.accounts, account.id).windows.find((w) => w.id === windowId)!;
      say(
        `Configured window "${effective.id}" on "${account.id}" (duration=${effective.duration_hours}h, pacing=${effective.pacing}, ` +
          `target=${pct(effective.target)}, hard_limit=${pct(effective.hard_limit)}).`,
      );
    },
  }),

  "account model": command({
    summary: "Set which model an account uses for a tier",
    usage: ["account model <account> --tier <max|high|medium|low> [options]"],
    options: {
      tier: ROUTING_OPTIONS.tier,
      model: option("<id>", "An exact id, or `*` for the newest version: 'grok-*'"),
      effort: option("<level>"),
      role: option("<primary|overflow>"),
      "turn-cost": option("<pct>", "Estimated share of a window per turn"),
      windows: option("<a,b>", "Windows this model draws from"),
      rm: flag("Remove the tier"),
    },
    examples: [
      "account model claude:work --tier high --effort high",
      "account model cursor:work --tier low --model 'grok-*-low'",
      "account model claude:work --tier low --rm",
    ],
    positionals: true,
    run({ paths, config, values, tier, required }) {
      const account = requireAccount(config.accounts, required(0));
      if (!values.tier) throw new Error("account model requires --tier <max|high|medium|low>");
      if (values.rm) {
        delete account.models[tier];
        saveConfig(config, paths);
        return say(`Removed tier "${tier}" from "${account.id}".`);
      }
      const spec: ModelTierSpec = (account.models[tier] ??= { role: "primary", optimistic_turn_cost: 0.002 });
      if (values.model !== undefined) spec.model = values.model;
      if (values.effort !== undefined) spec.effort = values.effort as ModelTierSpec["effort"];
      if (values.role !== undefined) spec.role = values.role as TierRole;
      if (values["turn-cost"]) spec.optimistic_turn_cost = parseFlexibleFraction(values["turn-cost"], "--turn-cost");
      if (values.windows !== undefined) {
        spec.windows = values.windows.split(",").map((s) => s.trim()).filter(Boolean);
      }
      const saved = saveConfig(config, paths);
      const effective = requireAccount(saved.accounts, account.id).models[tier]!;
      say(
        `Configured tier "${tier}" on "${account.id}" (model=${effective.model ?? "(cli-default)"}, ` +
          `effort=${effective.effort ?? "(default)"}, role=${effective.role}).`,
      );
    },
  }),
};
