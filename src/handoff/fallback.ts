import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StateStore } from "../db/store.js";
import { HandoffRecord, LeaseRecord } from "../types.js";

function safeGitOutput(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

export function getHandoffPathForWorktree(worktreePath: string): string {
  return join(worktreePath, ".hungry-agents", "handoff.md");
}

export function writeExplicitHandoff(params: {
  store: StateStore;
  lease: LeaseRecord;
  summaryMarkdown: string;
  nowMs?: number;
}): HandoffRecord {
  const now = params.nowMs ?? Date.now();
  const handoffPath = getHandoffPathForWorktree(params.lease.worktree_path);
  mkdirSync(dirname(handoffPath), { recursive: true });

  const headSha = safeGitOutput(params.lease.worktree_path, [
    "rev-parse",
    "--short",
    "HEAD",
  ]);
  const gitStatus = safeGitOutput(params.lease.worktree_path, [
    "status",
    "--short",
  ]);

  const doc = `# Agent Quota Rollover Handoff

- **From Account:** \`${params.lease.account_id}\` (\`${params.lease.cli}\`, tier \`${params.lease.tier}\`)
- **Lease ID:** \`${params.lease.lease_id}\`
- **Created At:** ${new Date(now).toISOString()}
- **Git HEAD:** \`${headSha ?? "not-a-git-repo"}\`

## Agent Checkpoint Summary

${params.summaryMarkdown.trim()}

## Working Tree Status at Checkpoint

\`\`\`text
${gitStatus && gitStatus.length > 0 ? gitStatus : "(clean working tree)"}
\`\`\`
`;

  writeFileSync(handoffPath, doc, "utf8");
  return params.store.registerHandoff({
    from_lease_id: params.lease.lease_id,
    worktree_path: params.lease.worktree_path,
    git_head_sha: headSha,
    handoff_path: handoffPath,
    tier: params.lease.tier,
    now_ms: now,
  });
}

/**
 * Zero-token fallback invoked by the outer shim when a session exits in
 * DRAINING / WRAPPING_UP / FUSED state without having written a fresh handoff.md.
 */
export function ensureFallbackHandoffOnExit(
  store: StateStore,
  lease: LeaseRecord,
  nowMs: number = Date.now(),
): HandoffRecord | null {
  if (
    lease.state !== "DRAINING" &&
    lease.state !== "WRAPPING_UP" &&
    lease.state !== "FUSED"
  ) {
    return null;
  }

  const handoffPath = getHandoffPathForWorktree(lease.worktree_path);
  const headSha = safeGitOutput(lease.worktree_path, [
    "rev-parse",
    "--short",
    "HEAD",
  ]);

  // If the agent already wrote/updated handoff.md during this session, just register it if needed
  if (existsSync(handoffPath)) {
    const mtimeMs = statSync(handoffPath).mtimeMs;
    if (mtimeMs >= lease.started_at_ms) {
      const existing = store.getPendingHandoff(lease.worktree_path);
      if (existing && existing.from_lease_id === lease.lease_id) {
        return existing;
      }
      return store.registerHandoff({
        from_lease_id: lease.lease_id,
        worktree_path: lease.worktree_path,
        git_head_sha: headSha,
        handoff_path: handoffPath,
        tier: lease.tier,
        now_ms: nowMs,
      });
    }
  }

  mkdirSync(dirname(handoffPath), { recursive: true });
  const gitStatus = safeGitOutput(lease.worktree_path, ["status", "--short"]);
  const gitDiffStat = safeGitOutput(lease.worktree_path, ["diff", "--stat"]);
  const lastCommit = safeGitOutput(lease.worktree_path, [
    "log",
    "-1",
    "--oneline",
  ]);

  const fallbackDoc = `# Automatic Quota Fuse Handoff (Zero-Token Fallback)

- **From Account:** \`${lease.account_id}\` (\`${lease.cli}\`, tier \`${lease.tier}\`)
- **Final Lease State:** \`${lease.state}\`
- **Generated At:** ${new Date(nowMs).toISOString()}
- **Latest Commit:** \`${lastCommit ?? "none"}\`

> The previous agent session hit its configured quota ceiling before writing an explicit summary. Inspect \`git status\`, \`git diff\`, and recent commits below to continue seamlessly.

## Working Tree Status (\`git status --short\`)

\`\`\`text
${gitStatus && gitStatus.length > 0 ? gitStatus : "(clean working tree)"}
\`\`\`

## Uncommitted Diff Summary (\`git diff --stat\`)

\`\`\`text
${gitDiffStat && gitDiffStat.length > 0 ? gitDiffStat : "(no unstaged diff)"}
\`\`\`
`;

  writeFileSync(handoffPath, fallbackDoc, "utf8");
  return store.registerHandoff({
    from_lease_id: lease.lease_id,
    worktree_path: lease.worktree_path,
    git_head_sha: headSha,
    handoff_path: handoffPath,
    tier: lease.tier,
    now_ms: nowMs,
  });
}
