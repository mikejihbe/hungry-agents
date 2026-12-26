import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FsStateStore } from "../state/fs-store.js";
import type { LeaseRecord } from "../types.js";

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
  nowMs?: number;
}): { handoffPath: string } {
  const { store, lease, nowMs = Date.now() } = params;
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
  });
  return { handoffPath };
}

/**
 * Zero-token fallback for the outer shim: a session that ran out of quota
 * without writing its handoff still leaves one behind.
 */
export function ensureFallbackHandoffOnExit(
  store: FsStateStore,
  lease: LeaseRecord,
  nowMs: number = Date.now(),
): string | null {
  if (!["DRAINING", "WRAPPING_UP", "FUSED"].includes(lease.state)) return null;
  let handoffPath = store.handoffFilePath(lease.lease_id);
  if (!existsSync(handoffPath) || statSync(handoffPath).mtimeMs < lease.started_at_ms) {
    const lastCommit = gitOutput(lease.worktree_path, "log", "-1", "--oneline") ?? "none";
    handoffPath = writeHandoff(store, lease, {
      title: "Automatic Quota Fuse Handoff (Zero-Token Fallback)",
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
