import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FsStateStore } from "../state/fs-store.js";
import type { LeaseRecord } from "../types.js";

/** Marks a handoff we wrote because the agent left none. */
export const FALLBACK_HANDOFF_TITLE = "Automatic Rollover Handoff (Zero-Token Fallback)";

/** What to tell an agent whose task may already be finished. */
export const IF_FINISHED =
  "If the task is finished, hand nothing off: a child posts its result to its parent, and any other session runs `hungry-agents handoff --done` (or checkpoint_handoff with done=true). Then end your turn.";

export const NOT_MANAGED =
  "Not inside a managed session. Start one with `hungry-agents open`, or see `hungry-agents handoffs`.";

function gitOutput(cwd: string, ...args: string[]): string | null {
  try {
    const stdio: ["ignore", "pipe", "ignore"] = ["ignore", "pipe", "ignore"];
    return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 3000, stdio }).trim();
  } catch {
    return null;
  }
}

/**
 * Writes to `$XDG_STATE_HOME/hungry-agents/handoffs/<lease-id>.md`, one file per
 * lease, so concurrent leases never overwrite each other and worktrees stay clean.
 */
function writeHandoff(
  store: FsStateStore,
  lease: LeaseRecord,
  doc: { title: string; facts: [string, string][]; body: string; blocks: [string, string][] },
): string {
  const facts = [
    ["Lease ID", `\`${lease.lease_id}\``],
    ["From Account", `\`${lease.account_id}\` (\`${lease.cli}\`, tier \`${lease.tier}\`)`],
    ["Worktree", `\`${lease.worktree_path}\``],
    ...doc.facts,
  ];
  const text = [
    `# ${doc.title}`,
    facts.map(([name, value]) => `- **${name}:** ${value}`).join("\n"),
    doc.body,
    ...doc.blocks.map(([heading, output]) => `## ${heading}\n\n\`\`\`text\n${output}\n\`\`\``),
  ].join("\n\n");
  const file = store.handoffFilePath(lease.lease_id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${text}\n`, "utf8");
  return file;
}

const workingTree = (lease: LeaseRecord) =>
  gitOutput(lease.worktree_path, "status", "--short") || "(clean working tree)";

export function writeExplicitHandoff(params: {
  store: FsStateStore;
  lease: LeaseRecord;
  summaryMarkdown: string;
  /** Move the session when this turn ends, even below the drain watermark. */
  move?: boolean | undefined;
  nowMs?: number;
}): { handoffPath: string; next: string } {
  const { store, lease, move, nowMs = Date.now() } = params;
  const head = gitOutput(lease.worktree_path, "rev-parse", "--short", "HEAD") ?? "not-a-git-repo";
  const handoffPath = writeHandoff(store, lease, {
    title: "Agent Quota Rollover Handoff",
    facts: [
      ["Created At", new Date(nowMs).toISOString()],
      ["Git HEAD", `\`${head}\``],
    ],
    body: `## Agent Checkpoint Summary\n\n${params.summaryMarkdown.trim()}`,
    blocks: [["Working Tree Status at Checkpoint", workingTree(lease)]],
  });
  store.updateLease(lease.lease_id, (l) => {
    l.handoff_path = handoffPath;
    l.heartbeat_at_ms = nowMs;
    if (move) l.move_requested = true;
    delete l.finished;
  });
  return { handoffPath, next: afterHandoff(lease, move) };
}

/** Records that nothing is left to do, and returns what the agent should do next. */
export function markFinished(
  store: FsStateStore,
  lease: LeaseRecord,
  handingOn: { summary?: string | undefined; move?: boolean | undefined } = {},
): string {
  if (handingOn.summary || handingOn.move) {
    throw new Error("Nothing saved: `done` says no work is left, so it takes no summary or move. Give one or the other.");
  }
  if (lease.parent_lease_id) {
    throw new Error(
      'A child finishes by posting its result: hungry-agents agents post --kind result --outcome succeeded --body "…" (or MCP post_to_parent)',
    );
  }
  store.updateLease(lease.lease_id, (l) => {
    l.finished = true;
    l.handoff_path = null;
    delete l.move_requested;
  });
  // Left there, it would pass for the handoff of whatever is asked next.
  rmSync(store.handoffFilePath(lease.lease_id), { force: true });
  return "Saved. End your turn now. This session will end, not move, if its account runs out of quota. A new request reopens the task.";
}

/** What the agent should do once its handoff is saved. */
function afterHandoff(lease: LeaseRecord, move = false): string {
  const restart = "Do not ask the user to restart anything.";
  if (lease.state === "EXITED") {
    return `Saved. Nothing will move this session by itself. To carry the work on elsewhere: hungry-agents resume ${lease.lease_id}`;
  }
  if (move) {
    return `End your turn now; hungry-agents starts a new session, on another account if one is free. ${restart}`;
  }
  if (lease.state === "ACTIVE") {
    return "Saved. This account is not near its limit, so the session stays. Ask to move if you want a new session anyway.";
  }
  return `End your turn now; hungry-agents moves this session to another account, unless it is a child that has already reported. ${restart}`;
}

/**
 * Zero-token fallback, written after the CLI exits: a session that ran out of quota
 * without writing its handoff still leaves one behind.
 */
export function ensureFallbackHandoffOnExit(
  store: FsStateStore,
  lease: LeaseRecord,
  nowMs: number = Date.now(),
): string | null {
  if (lease.finished || !["DRAINING", "WRAPPING_UP", "ROLLING_OVER"].includes(lease.state)) return null;
  let handoffPath = store.handoffFilePath(lease.lease_id);
  if (!existsSync(handoffPath) || statSync(handoffPath).mtimeMs < lease.started_at_ms) {
    const lastCommit = gitOutput(lease.worktree_path, "log", "-1", "--oneline") ?? "none";
    handoffPath = writeHandoff(store, lease, {
      title: FALLBACK_HANDOFF_TITLE,
      facts: [
        ["Final Lease State", `\`${lease.state}\``],
        ["Generated At", new Date(nowMs).toISOString()],
        ["Latest Commit", `\`${lastCommit}\``],
      ],
      body: "> The previous agent session hit its configured quota ceiling before writing an explicit summary. Inspect `git status`, `git diff`, and recent commits below to continue seamlessly.",
      blocks: [
        ["Working Tree Status (`git status --short`)", workingTree(lease)],
        [
          "Uncommitted Diff Summary (`git diff --stat`)",
          gitOutput(lease.worktree_path, "diff", "--stat") || "(no unstaged diff)",
        ],
      ],
    });
  }
  store.updateLease(lease.lease_id, (l) => {
    l.handoff_path = handoffPath;
  });
  return handoffPath;
}
