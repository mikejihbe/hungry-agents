import { AccountSpec, DefaultsConfig, UntaggedProjectPolicy } from "../types.js";
import type { ProjectScope } from "./resolve.js";

export function parseTagList(input: string): string[] {
  if (input.trim() === "") return [];
  return [
    ...new Set(
      input
        .split(/[,;\s]+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

export function normalizeTagArray(tags: string[] | undefined): string[] {
  if (!tags?.length) return [];
  return [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
}

export function anyAccountTagged(accounts: AccountSpec[]): boolean {
  return accounts.some((a) => normalizeTagArray(a.tags).length > 0);
}

function tagsIntersect(a: string[], b: string[]): boolean {
  const set = new Set(a);
  return b.some((t) => set.has(t));
}

export function evaluateAccountScope(
  account: AccountSpec,
  project: ProjectScope,
  defaults: DefaultsConfig,
  taggedAccountsExist: boolean,
): { eligible: boolean; reason?: string } {
  const accountTags = normalizeTagArray(account.tags);
  const projectTags = normalizeTagArray(project.tags);

  if (projectTags.length > 0) {
    if (accountTags.length === 0) {
      if (defaults.tagged_projects_require_tagged_accounts) {
        return {
          eligible: false,
          reason: `project tags [${projectTags.join(", ")}] require a tagged account`,
        };
      }
      return { eligible: true };
    }
    if (!tagsIntersect(accountTags, projectTags)) {
      return {
        eligible: false,
        reason: `account tags [${accountTags.join(", ")}] do not match project tags [${projectTags.join(", ")}]`,
      };
    }
    return { eligible: true };
  }

  if (!taggedAccountsExist) {
    return { eligible: true };
  }

  const policy = defaults.untagged_project_policy;
  if (policy === "allow_all") {
    return { eligible: true };
  }
  if (policy === "deny") {
    return {
      eligible: false,
      reason:
        "untagged project with tagged accounts configured (untagged_project_policy=deny)",
    };
  }

  if (accountTags.length === 0) {
    return { eligible: true };
  }
  return {
    eligible: false,
    reason: `untagged project excludes tagged account (policy=${policy})`,
  };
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

  if (project.tags.length === 0) {
    const hint =
      project.toplevel != null
        ? ` Tag repo: hungry-agents project tags set work (writes ${project.toplevel}/.hungry-agents.toml)`
        : "";
    if (defaults.untagged_project_policy === "untagged_accounts_only") {
      return (
        "Project has no scheduling tags; only untagged accounts are eligible." +
        hint
      );
    }
    if (defaults.untagged_project_policy === "deny") {
      return "Project has no scheduling tags; no accounts are eligible (untagged_project_policy=deny)." + hint;
    }
  }

  return undefined;
}

export function emitScopeWarning(
  write: (line: string) => void,
  warning: string | undefined,
): void {
  if (warning) {
    write(`[hungry-agents] ${warning}\n`);
  }
}

export function isUntaggedProjectPolicy(
  val: string,
): val is UntaggedProjectPolicy {
  return (
    val === "untagged_accounts_only" ||
    val === "allow_all" ||
    val === "deny"
  );
}