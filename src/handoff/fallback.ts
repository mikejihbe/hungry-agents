import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { FsStateStore } from "../state/fs-store.js";
import { LeaseRecord } from "../types.js";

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

/**
 * Writes a collision-free per-lease handoff file at `$XDG_STATE_HOME/hungry-agents/handoffs/<lease-id>.md`
 * so concurrent leases in the same worktree never overwrite each other and git worktrees stay clean.
 */
export function writeExplicitHandoff(params: {
  store: FsStateStore;
  lease: LeaseRecord;
  summaryMarkdown: string;
  /** Move the session when this turn ends, even below the drain watermark. */
  move?: boolean;
  nowMs?: number;
}): { handoffPath: string; next: string } {
  const now = params.nowMs ?? Date.now();
  const handoffPath = params.store.handoffFilePath(params.lease.lease_id);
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

- **Lease ID:** \`${params.lease.lease_id}\`
- **From Account:** \`${params.lease.account_id}\` (\`${params.lease.cli}\`, tier \`${params.lease.tier}\`)
- **Worktree:** \`${params.lease.worktree_path}\`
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
  params.store.updateLease(params.lease.lease_id, (l) => {
    l.handoff_path = handoffPath;
    l.heartbeat_at_ms = now;
    if (params.move) l.move_requested = true;
  });
  const restart = "Do not ask the user to restart anything.";
  return {
    handoffPath,
    next: params.move
      ? `End your turn now; hungry-agents starts a new session, on another account if one is free. ${restart}`
      : ["ACTIVE", "EXITED"].includes(params.lease.state)
        ? "Saved. This account is not near its limit, so the session stays. Ask to move if you want a new session anyway."
        : `End your turn now; hungry-agents moves this session to another account, unless it is a child that has already reported. ${restart}`,
  };
}

/**
 * Zero-token fallback invoked by the outer shim when a session exits in
 * DRAINING / WRAPPING_UP / FUSED state without having written its per-lease handoff file.
 */
export function ensureFallbackHandoffOnExit(
  store: FsStateStore,
  lease: LeaseRecord,
  nowMs: number = Date.now(),
): string | null {
  if (
    lease.state !== "DRAINING" &&
    lease.state !== "WRAPPING_UP" &&
    lease.state !== "FUSED"
  ) {
    return null;
  }

  const handoffPath = store.handoffFilePath(lease.lease_id);
  if (existsSync(handoffPath) && statSync(handoffPath).mtimeMs >= lease.started_at_ms) {
    store.updateLease(lease.lease_id, (l) => {
      l.handoff_path = handoffPath;
    });
    return handoffPath;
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

- **Lease ID:** \`${lease.lease_id}\`
- **From Account:** \`${lease.account_id}\` (\`${lease.cli}\`, tier \`${lease.tier}\`)
- **Worktree:** \`${lease.worktree_path}\`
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
  store.updateLease(lease.lease_id, (l) => {
    l.handoff_path = handoffPath;
  });
  return handoffPath;
}
