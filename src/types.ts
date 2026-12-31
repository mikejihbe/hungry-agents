export const HARNESS_IDS = ["claude", "grok", "agy", "cursor", "opencode", "codex"] as const;
/** The package version, as we report it to others. */
export const VERSION = "0.4.0";

export type HarnessId = (typeof HARNESS_IDS)[number];

/**
 * The binary each harness is started with. Most harness CLIs are
 * named after their harness id; `cursor` is the exception (`cursor` opens the
 * IDE, `cursor-agent` is the CLI we route).
 */
export const HARNESS_BINARY_NAMES: Record<HarnessId, string> = {
  claude: "claude",
  grok: "grok",
  agy: "agy",
  cursor: "cursor-agent",
  opencode: "opencode",
  codex: "codex",
};

export const CAPABILITY_TIERS = ["max", "high", "medium", "low"] as const;
export type CapabilityTier = (typeof CAPABILITY_TIERS)[number];

export const COLLECTOR_KINDS = [
  "claude-oauth",
  "grok-stdio",
  "agy-cli",
  "cursor-dashboard",
  "codex-app-server",
  "local-http",
  "manual",
] as const;
export type CollectorKind = (typeof COLLECTOR_KINDS)[number];

export type WindowKind = "rolling" | "calendar";
export type WindowPacing = "none" | "corridor";

export interface WindowSpec {
  id: string;
  kind: WindowKind;
  duration_hours: number;
  anchor_iso?: string | undefined;
  target: number;
  hard_limit: number;
  pacing: WindowPacing;
  burst_allowance: number;
}

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
type EffortLevel = (typeof EFFORT_LEVELS)[number];

export type TierRole = "primary" | "overflow";

export interface ModelTierSpec {
  model?: string | undefined;
  effort?: EffortLevel | undefined;
  role: TierRole;
  windows?: string[] | undefined;
  optimistic_turn_cost: number;
}

interface CollectorOptions {
  base_url?: string | undefined;
  api_key?: string | undefined;
  bucket_group?: string | undefined;
  timeout_ms?: number | undefined;
  binary?: string | undefined;
  /** Explicit JSON file with an `accessToken` field (cursor accounts). */
  auth_file?: string | undefined;
}

export type UntaggedProjectPolicy =
  | "untagged_accounts_only"
  | "allow_all"
  | "deny";

export interface ProjectOriginSpec {
  /** Normalized origin id, e.g. `github.com/org/repo`. */
  origin: string;
  tags: string[];
}

/** `bypass` runs tools without asking; `prompt` leaves the harness's own checks on. */
export const PERMISSION_MODES = ["bypass", "prompt"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** `trust` opens a session's folder without the harness's trust dialog; `prompt` leaves it to ask. */
export const FOLDER_TRUST_MODES = ["trust", "prompt"] as const;
export type FolderTrustMode = (typeof FOLDER_TRUST_MODES)[number];

export interface AccountSpec {
  /** Overrides `defaults.permission_mode` for this account. */
  permission_mode?: PermissionMode | undefined;
  /** Overrides `defaults.folder_trust` for this account. */
  folder_trust?: FolderTrustMode | undefined;
  id: string;
  cli: HarnessId;
  enabled: boolean;
  /** Scheduling tags; empty = eligible for any project (universal). */
  tags: string[];
  /**
   * Strict included-quota mode: roll over at `hard_limit` and fail closed on
   * stale/missing probes so the account never drifts into paid overage.
   * `false` = allow overage (soft cap; pair with `max_overage_usd` for a budget).
   * Legacy config key `overage_capable` (same polarity) is still accepted.
   */
  included_only: boolean;
  /**
   * Max attributed API-list-price USD per calendar month (UTC) for paid overflow
   * on this account. `null`/unset = included-quota only (roll over at hard_limit).
   * `0` = same strict cap as unset. `> 0` enables last-resort paid overflow.
   */
  max_overage_usd: number | null;
  max_concurrency?: number | undefined;
  collector: CollectorKind;
  collector_options: CollectorOptions;
  profile_dir: string;
  env: Record<string, string>;
  extra_args: string[];
  windows: WindowSpec[];
  models: Partial<Record<CapabilityTier, ModelTierSpec>>;
}

export interface DefaultsConfig {
  default_tier: CapabilityTier;
  warn_watermark: number;
  rollover_watermark: number;
  hard_abort_watermark: number;
  wrap_up_grace_calls: number;
  probe_interval_sec: number;
  max_probe_staleness_sec: number;
  cache_ttl_sec: number;
  max_cache_stickiness_bonus: number;
  auto_discover_windows: boolean;
  allow_git_commit_no_verify: boolean;
  /** @default bypass */
  permission_mode: PermissionMode;
  /** @default trust */
  folder_trust: FolderTrustMode;
  /**
   * When some accounts have tags and the project has none.
   * @default untagged_accounts_only
   */
  untagged_project_policy: UntaggedProjectPolicy;
  /** When true, tagged projects reject untagged accounts. */
  tagged_projects_require_tagged_accounts: boolean;
}

export interface HungryConfig {
  version: 2;
  defaults: DefaultsConfig;
  accounts: AccountSpec[];
  /** Global project tag rules keyed by normalized git origin. */
  projects: ProjectOriginSpec[];
}

export type ProbeStatus =
  | "ok"
  | "auth_err"
  | "rate_limited"
  | "unreachable"
  | "parse_err"
  | "unsupported";

export interface StoredWindowQuote {
  window_id: string;
  probed_at_ms: number;
  utilization: number;
  resets_at_ms: number | null;
  duration_hours_hint?: number | undefined;
  raw_used?: number | null;
  raw_limit?: number | null;
  status: ProbeStatus;
  latency_ms: number;
  error_msg?: string | null;
}

export interface AccountRateLimitState {
  limited_at_ms: number;
  retry_at_ms: number;
  consecutive_429s: number;
  retry_after_source: "header" | "backoff";
  error_msg?: string | null;
}

export interface AccountQuotaFile {
  account_id: string;
  updated_at_ms: number;
  extra_usage_enabled?: boolean | null;
  /** Active cooldown when the usage probe endpoint itself returned HTTP 429. */
  rate_limit?: AccountRateLimitState | null;
  /** Set when a running harness directly hit a provider over-quota failure. */
  quota_exhausted_until_ms?: number | null;
  windows: Record<string, StoredWindowQuote>;
}

export type LeaseState =
  | "ACTIVE"
  | "DRAINING"
  | "WRAPPING_UP"
  | "ROLLING_OVER"
  | "EXITED";

interface OptimisticTurnEntry {
  at_ms: number;
  delta_utilization: number;
  window_ids: string[];
  est_tokens: number;
  /** Set when the lease has since moved to another account. */
  account_id?: string;
}

export interface LeaseRecord {
  lease_id: string;
  parent_lease_id: string | null;
  account_id: string;
  /** Transcript turns already counted toward max_overage_usd, billed or not. */
  billed_message_ids: string[];
  cli: HarnessId;
  tier: CapabilityTier;
  model_id: string | null;
  /** The model's tier on this account when it differs from the session's requested tier. */
  model_tier?: CapabilityTier | undefined;
  pid: number;
  /** When `pid` started, from `startOf`. Missing on older leases, or if the system would not say. */
  pid_started?: string | undefined;
  host: string;
  /** Names the machine when its host name changes. */
  machine?: string;
  /** The CLI running now, which outlives the session's own process if that is killed. */
  harness?: { pid: number; started: string | undefined };
  worktree_path: string;
  state: LeaseState;
  grace_remaining: number;
  started_at_ms: number;
  heartbeat_at_ms: number;
  ended_at_ms: number | null;
  exit_code: number | null;
  estimated_cached_tokens: number;
  handoff_path: string | null;
  /** Harness sessions this lease ran before it moved. */
  earlier_session_ids?: string[];
  turns: OptimisticTurnEntry[];
  /** Last lease state announced to a harness that is told only on changes (agy). */
  notified_state?: LeaseState;
  /** The harness's own session id, so a resumed session can find its old parent. */
  harness_session_id?: string;
  /** Name carried over from before a move, so the new session keeps it. */
  session_name?: string;
  /** The name last shown on the session's terminal window. */
  window_name?: string;
  /** Rex block the session was started in, to say which window it is. */
  rex_block?: string;
  /** When the harness last finished a turn, or was reopened without one; cleared by the first hook of the next. */
  turn_ended_at_ms?: number;
  /** The agent asked to move, whatever the quota meter says. */
  move_requested?: boolean;
  /** The agent said its task is done, and has been given nothing since: it ends rather than moves. */
  finished?: boolean;
  /** Already told once, on stopping while draining, to hand off. */
  handoff_nudged?: boolean;
  /** The last Stop hook gave this parent a report, and left telling it to wait for that child to the next one. */
  wait_postponed?: boolean;
  /** Set while the session is moving or waiting for quota, holding no account. */
  between_accounts?: boolean;
  /** Something to tell the agent at the next event that can carry text. */
  pending_notice?: string;
  /** Accounts this session has moved off. */
  left_accounts?: Array<{ account_id: string; at_ms: number }>;
}

export interface WindowEvaluation {
  window_id: string;
  probed_utilization: number;
  optimistic_delta: number;
  effective_utilization: number;
  corridor_ceiling: number;
  hard_limit: number;
  target: number;
  resets_at_ms: number;
  remaining_hours: number;
  elapsed_fraction: number;
  probe_age_sec: number | null;
  probe_status: ProbeStatus | "missing";
  eligible: boolean;
  disqualify_reason?: string;
}

export interface CandidateEvaluation {
  account_id: string;
  cli: HarnessId;
  role: TierRole;
  tier: CapabilityTier;
  model_tier?: CapabilityTier | undefined;
  model_spec: ModelTierSpec;
  model_refused?: true;
  active_leases: number;
  max_concurrency: number | null;
  warm_cache_tokens: number;
  cache_stickiness_bonus: number;
  eligible: boolean;
  disqualify_reason?: string | undefined;
  score: number;
  max_window_ratio: number;
  windows: WindowEvaluation[];
  overage_attributed_usd?: number;
  overage_cap_usd?: number;
  paid_overage_fallback?: boolean;
}

interface RoutingProjectScope {
  is_git_repo: boolean;
  origin_id: string | null;
  origin_url: string | null;
  tags: string[];
  tag_sources: string[];
  path_fallback: boolean;
}

export interface RoutingResult {
  decided_at_ms: number;
  requested_tier: CapabilityTier;
  requested_cli?: HarnessId | undefined;
  chosen: CandidateEvaluation | null;
  used_overflow: boolean;
  used_paid_overage_fallback: boolean;
  candidates: CandidateEvaluation[];
  project_scope: RoutingProjectScope;
  scope_warning?: string | undefined;
}
