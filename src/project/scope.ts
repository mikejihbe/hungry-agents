import type { AccountSpec, DefaultsConfig, UntaggedProjectPolicy } from "../types.js";

export interface ProjectScope {
  cwd: string;
  is_git_repo: boolean;
  toplevel: string | null;
  common_dir: string | null;
  origin_url: string | null;
  origin_id: string | null;
  upstream_url: string | null;
  tags: string[];
  tag_sources: string[];
  path_fallback: boolean;
}

export const UNTAGGED_PROJECT_POLICIES: readonly UntaggedProjectPolicy[] = [
  "untagged_accounts_only",
  "allow_all",
  "deny",
];

export function parseTagList(input: string): string[] {
  return normalizeTagArray(input.split(/[,;\s]+/));
}

export function normalizeTagArray(tags: string[] | undefined): string[] {
  if (!tags?.length) return [];
  return [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
}

export function anyAccountTagged(accounts: AccountSpec[]): boolean {
  return accounts.some((a) => normalizeTagArray(a.tags).length > 0);
}

/** Why this account may not work on this project, or null when it may. */
export function scopeConflict(
  account: AccountSpec,
  project: ProjectScope,
  defaults: DefaultsConfig,
  taggedAccountsExist: boolean,
): string | null {
  const accountTags = normalizeTagArray(account.tags);
  const projectTags = normalizeTagArray(project.tags);
  if (projectTags.length > 0) {
    if (accountTags.length === 0) {
      return defaults.tagged_projects_require_tagged_accounts
        ? `project tags [${projectTags.join(", ")}] require a tagged account`
        : null;
    }
    return accountTags.some((tag) => projectTags.includes(tag))
      ? null
      : `account tags [${accountTags.join(", ")}] do not match project tags [${projectTags.join(", ")}]`;
  }
  const policy = defaults.untagged_project_policy;
  if (!taggedAccountsExist || policy === "allow_all") return null;
  if (policy === "deny") {
    return "untagged project with tagged accounts configured (untagged_project_policy=deny)";
  }
  return accountTags.length === 0 ? null : `untagged project excludes tagged account (policy=${policy})`;
}

export function formatScopeWarning(
  project: ProjectScope,
  defaults: DefaultsConfig,
  taggedAccountsExist: boolean,
): string | undefined {
  if (!taggedAccountsExist) return undefined;

  if (!project.is_git_repo) {
    return (
      "Current directory is not a git repo; project tags are unavailable — " +
      "only untagged accounts match untagged-project policy."
    );
  }

  const policy = defaults.untagged_project_policy;
  if (project.tags.length > 0 || policy === "allow_all") return undefined;
  const effect =
    policy === "deny"
      ? "no accounts are eligible (untagged_project_policy=deny)"
      : "only untagged accounts are eligible";
  const hint = project.toplevel
    ? ` Tag repo: hungry-agents project tags set work (writes ${project.toplevel}/.hungry-agents.toml)`
    : "";
  return `Project has no scheduling tags; ${effect}.${hint}`;
}

export function emitScopeWarning(
  write: (line: string) => void,
  warning: string | undefined,
): void {
  if (warning) {
    write(`[hungry-agents] ${warning}\n`);
  }
}
