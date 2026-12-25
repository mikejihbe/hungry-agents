import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HungryConfig, AccountSpec, HarnessId, HARNESS_BINARY_NAMES, CapabilityTier } from "../types.js";
import { HungryPaths, toSafeFileSlug, expandTilde } from "../paths.js";
import { harnessArtifactPaths } from "../shims/harness-artifacts.js";
import {
  buildPathWithoutShims,
  resolveUpstreamBinary,
} from "../shims/resolve-binary.js";

export interface LocatedProviderSession {
  sessionId: string;
  sourceCli: HarnessId;
  /** Hungry Agents account that owns the profile used to reach this session (if known). */
  accountId: string | null;
  worktreePath: string | null;
  /** What the session was last running on, when its transcript says. */
  model?: string;
  effort?: string;
  title: string | null;
  /** Markdown transcript body (without outer wrapper). */
  transcriptMarkdown: string;
}

const DEFAULT_MAX_TRANSCRIPT_CHARS = 350_000;

export function isLikelyHungryLeaseId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    id.trim(),
  );
}

function accountProfileDir(account: AccountSpec, paths: HungryPaths): string {
  return (
    account.profile_dir ?? join(paths.profilesDir, toSafeFileSlug(account.id))
  );
}

function probeEnvForAccount(
  account: AccountSpec,
  paths: HungryPaths,
): NodeJS.ProcessEnv {
  const profileDir = accountProfileDir(account, paths);
  const artifacts = harnessArtifactPaths(paths);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: buildPathWithoutShims(paths.shimsDir, process.env.PATH ?? ""),
  };
  if (account.cli === "claude") {
    env.CLAUDE_CONFIG_DIR = profileDir;
  } else if (account.cli === "grok") {
    env.GROK_AUTH_PATH = join(profileDir, "auth.json");
    env.CLAUDE_CONFIG_DIR = artifacts.grokCompatConfigDir;
    env.GROK_HOME = profileDir;
  } else if (account.cli === "opencode") {
    env.OPENCODE_CONFIG_DIR = profileDir;
  }
  for (const [k, v] of Object.entries(account.env)) {
    env[k] = v;
  }
  return env;
}

function opencodeDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OPENCODE_DATA?.trim()) {
    return expandTilde(env.OPENCODE_DATA.trim());
  }
  const dataHome = env.XDG_DATA_HOME
    ? expandTilde(env.XDG_DATA_HOME)
    : join(homedir(), ".local", "share");
  return join(dataHome, "opencode");
}

function tryExecCapture(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  maxBytes = 8 * 1024 * 1024,
): string | null {
  try {
    const out = execFileSync(binary, args, {
      env,
      encoding: "utf8",
      maxBuffer: maxBytes,
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

export function truncateMarkdown(body: string, maxChars: number): string {
  if (body.length <= maxChars) return body;
  const head = body.slice(0, Math.floor(maxChars * 0.85));
  const tail = body.slice(-Math.floor(maxChars * 0.1));
  return (
    `${head}\n\n---\n*[transcript truncated: ${body.length.toLocaleString()} chars → ${maxChars.toLocaleString()} max; middle omitted]*\n---\n\n${tail}`
  );
}

export function opencodeExportToMarkdown(rawJson: string): string {
  const data = JSON.parse(rawJson) as {
    info?: {
      id?: string;
      title?: string;
      location?: { directory?: string };
    };
    messages?: Array<{
      type?: string;
      text?: string;
      content?: Array<{ type?: string; text?: string }>;
    }>;
  };
  const lines: string[] = [];
  if (data.info?.title) {
    lines.push(`**Title:** ${data.info.title}`);
  }
  if (data.info?.location?.directory) {
    lines.push(`**Directory:** ${data.info.location.directory}`);
  }
  if (lines.length) lines.push("");

  for (const msg of data.messages ?? []) {
    const role =
      msg.type === "user"
        ? "User"
        : msg.type === "assistant"
          ? "Assistant"
          : null;
    if (!role) continue;
    const chunks: string[] = [];
    if (msg.text?.trim()) chunks.push(msg.text.trim());
    for (const block of msg.content ?? []) {
      if (
        (block.type === "text" || block.type === "reasoning") &&
        block.text?.trim()
      ) {
        const label = block.type === "reasoning" ? "(reasoning) " : "";
        chunks.push(`${label}${block.text.trim()}`);
      }
    }
    if (!chunks.length) continue;
    lines.push(`### ${role}`, "", chunks.join("\n\n"), "");
  }
  return lines.join("\n").trim();
}

export function claudeJsonlToMarkdown(filePath: string): string {
  const raw = readFileSync(filePath, "utf8");
  const lines: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(row.type ?? "");
    if (type === "user") {
      const msg = row.message as { content?: unknown } | undefined;
      const text = extractAnthropicContentText(msg?.content);
      if (text) lines.push("### User", "", text, "");
    } else if (type === "assistant") {
      const msg = row.message as { content?: unknown } | undefined;
      const text = extractAnthropicContentText(msg?.content);
      if (text) lines.push("### Assistant", "", text, "");
    }
  }
  return lines.join("\n").trim();
}

function extractAnthropicContentText(content: unknown): string | null {
  if (typeof content === "string" && content.trim()) return content.trim();
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: string; text?: string };
    if (b.type === "text" && b.text?.trim()) parts.push(b.text.trim());
  }
  return parts.length ? parts.join("\n\n") : null;
}

function findClaudeSessionJsonl(
  roots: string[],
  sessionId: string,
): string | null {
  const needle = `${sessionId}.jsonl`;
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const hit = walkForFile(root, needle, 8);
    if (hit) return hit;
  }
  return null;
}

function walkForFile(
  dir: string,
  fileName: string,
  depthLeft: number,
): string | null {
  if (depthLeft < 0) return null;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (name === fileName) {
      try {
        if (statSync(full).isFile()) return full;
      } catch {
        continue;
      }
    }
    if (depthLeft === 0) continue;
    try {
      if (statSync(full).isDirectory()) {
        const nested = walkForFile(full, fileName, depthLeft - 1);
        if (nested) return nested;
      }
    } catch {
      // skip
    }
  }
  return null;
}

function claudeJsonlOwningAccount(
  jsonl: string,
  accounts: AccountSpec[],
  paths: HungryPaths,
): AccountSpec | null {
  for (const a of accounts) {
    if (a.cli !== "claude" || !a.enabled) continue;
    const root = join(accountProfileDir(a, paths), "projects");
    if (jsonl.startsWith(root)) return a;
  }
  const defaultProjects = join(homedir(), ".claude", "projects");
  if (!jsonl.startsWith(defaultProjects)) return null;

  for (const a of accounts) {
    if (a.cli !== "claude" || !a.enabled) continue;
    const profile = accountProfileDir(a, paths);
    if (profile === join(homedir(), ".claude")) return a;
  }
  const enabled = accounts.filter((a) => a.cli === "claude" && a.enabled);
  return enabled.length === 1 ? (enabled[0] ?? null) : null;
}

function claudeProjectRoots(
  accounts: AccountSpec[],
  paths: HungryPaths,
): string[] {
  const roots = new Set<string>();
  for (const a of accounts) {
    if (a.cli !== "claude" || !a.enabled) continue;
    roots.add(join(accountProfileDir(a, paths), "projects"));
  }
  roots.add(join(homedir(), ".claude", "projects"));
  return [...roots];
}

function tryLocateOpencode(
  sessionId: string,
  accounts: AccountSpec[],
  paths: HungryPaths,
): LocatedProviderSession | null {
  const bin = resolveUpstreamBinary(HARNESS_BINARY_NAMES.opencode, paths.shimsDir);
  if (!bin) return null;
  const opencodeAccounts = accounts.filter((a) => a.enabled && a.cli === "opencode");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: buildPathWithoutShims(paths.shimsDir, process.env.PATH ?? ""),
  };
  if (opencodeAccounts[0]) {
    Object.assign(env, probeEnvForAccount(opencodeAccounts[0], paths));
  }

  const raw = tryExecCapture(bin, ["session", "export", sessionId], env);
  if (!raw) return null;

  let markdown: string;
  try {
    markdown = opencodeExportToMarkdown(raw);
  } catch {
    return null;
  }
  const info = JSON.parse(raw).info as {
    title?: string;
    location?: { directory?: string };
  };
  return {
    sessionId,
    sourceCli: "opencode",
    accountId: opencodeAccounts[0]?.id ?? null,
    worktreePath: info?.location?.directory ?? null,
    title: info?.title ?? null,
    transcriptMarkdown: markdown,
  };
}

function tryLocateClaude(
  sessionId: string,
  accounts: AccountSpec[],
  paths: HungryPaths,
): LocatedProviderSession | null {
  const roots = claudeProjectRoots(accounts, paths);
  const jsonl = findClaudeSessionJsonl(roots, sessionId);
  if (!jsonl) return null;

  const owning = claudeJsonlOwningAccount(jsonl, accounts, paths);

  const markdown = claudeJsonlToMarkdown(jsonl);
  if (!markdown) return null;

  return {
    sessionId,
    sourceCli: "claude",
    accountId: owning?.id ?? null,
    worktreePath: readClaudeSessionCwd(jsonl) ?? decodeClaudeProjectsPath(jsonl),
    ...readClaudeSessionModel(jsonl),
    title: null,
    transcriptMarkdown: markdown,
  };
}

/**
 * The directory a claude session last ran in, as recorded in its transcript.
 * The project folder name can't be decoded reliably: it uses "-" for "/" too.
 */
export function readClaudeSessionCwd(jsonlPath: string): string | null {
  const matches = readFileSync(jsonlPath, "utf8").match(
    /"cwd":"(?:\\.|[^"\\])*"/g,
  );
  const last = matches?.at(-1);
  return last ? (JSON.parse(`{${last}}`) as { cwd: string }).cwd : null;
}

/** The model and effort of the last reply in the main thread. */
export function readClaudeSessionModel(jsonlPath: string): {
  model?: string;
  effort?: string;
} {
  const lines = readFileSync(jsonlPath, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes('"model"')) continue;
    try {
      const row = JSON.parse(lines[i]!) as {
        type?: string;
        isSidechain?: boolean;
        effort?: string;
        message?: { model?: string };
      };
      const model = row.message?.model;
      if (row.type !== "assistant" || row.isSidechain) continue;
      if (!model || model.startsWith("<")) continue;
      return { model, ...(row.effort ? { effort: row.effort } : {}) };
    } catch {
      // A partly written last line.
    }
  }
  return {};
}

/** The tier whose configured model is this one, e.g. "claude-opus-5-5" → opus. */
export function tierForModel(
  accounts: AccountSpec[],
  cli: HarnessId,
  model: string,
): CapabilityTier | null {
  for (const account of accounts) {
    if (account.cli !== cli) continue;
    for (const [tier, spec] of Object.entries(account.models)) {
      if (spec?.model && model.includes(spec.model)) return tier as CapabilityTier;
    }
  }
  return null;
}

export function decodeClaudeProjectsPath(jsonlPath: string): string | null {
  const marker = "/projects/";
  const idx = jsonlPath.indexOf(marker);
  if (idx === -1) return null;
  const rest = jsonlPath.slice(idx + marker.length);
  const encoded = rest.split("/")[0];
  if (!encoded?.startsWith("-")) return null;
  return `/${encoded.slice(1).replace(/-/g, "/")}`;
}

const AGY_CONVERSATION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function antigravityCliRoots(
  accounts: AccountSpec[],
  paths: HungryPaths,
  home: string = homedir(),
): Array<{ root: string; accountId: string | null }> {
  const seen = new Set<string>();
  const out: Array<{ root: string; accountId: string | null }> = [];
  const add = (root: string, accountId: string | null) => {
    const norm = root.replace(/\/+$/, "");
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push({ root: norm, accountId });
  };

  add(join(home, ".gemini", "antigravity-cli"), null);
  for (const account of accounts) {
    if (account.cli !== "agy") continue;
    const profileDir = accountProfileDir(account, paths);
    add(join(profileDir, "antigravity-cli"), account.id);
    add(join(profileDir, ".gemini", "antigravity-cli"), account.id);
    if (account.env.GEMINI_HOME?.trim()) {
      add(
        join(expandTilde(account.env.GEMINI_HOME.trim()), "antigravity-cli"),
        account.id,
      );
    }
  }
  return out;
}

export function parseAgyAnnotationTitle(annotationPath: string): string | null {
  if (!existsSync(annotationPath)) return null;
  const raw = readFileSync(annotationPath, "utf8");
  const m = raw.match(/title:"((?:\\.|[^"\\])*)"/);
  if (!m) return null;
  return m[1]!.replace(/\\"/g, '"').trim() || null;
}

function agyTranscriptPath(antigravityRoot: string, sessionId: string): string {
  return join(
    antigravityRoot,
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
}

function agyConversationDbPath(
  antigravityRoot: string,
  sessionId: string,
): string {
  return join(antigravityRoot, "conversations", `${sessionId}.db`);
}

function extractAgyUserRequest(content: string): string | null {
  const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return m?.[1]?.trim() || null;
}

function isAgyToolDumpContent(content: string): boolean {
  const c = content.trim();
  if (
    c.includes("Showing lines ") ||
    c.includes("Command output:") ||
    c.startsWith("Created At:")
  ) {
    return true;
  }
  if (c.includes('{"Path":') && c.includes("Showing lines")) return true;
  return false;
}

export function agyTranscriptJsonlToMarkdown(rawJsonl: string): {
  markdown: string;
  worktreePath: string | null;
} {
  const lines: string[] = [];
  let worktreePath: string | null = null;

  for (const line of rawJsonl.split("\n")) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = String(row.type ?? "");
    if (type === "USER_INPUT" || type === "USER_EXPLICIT") {
      const content = String(row.content ?? "");
      const request = extractAgyUserRequest(content) ?? content.trim();
      if (request) {
        lines.push("### User", "", request, "");
        const cwd = content.match(
          /Command output:\s*\/?(?:Users|home)[^\r\n]+/i,
        );
        if (!worktreePath && cwd) {
          const pathLine = cwd[0].replace(/^Command output:\s*/, "").trim();
          if (pathLine.startsWith("/")) worktreePath = pathLine;
        }
      }
    } else if (type === "PLANNER_RESPONSE") {
      const thinking = String(row.thinking ?? "").trim();
      const tools = Array.isArray(row.tool_calls)
        ? (row.tool_calls as Array<{ name?: string }>)
            .map((t) => t.name)
            .filter(Boolean)
        : [];
      const parts: string[] = [];
      if (thinking) parts.push(thinking);
      if (tools.length) parts.push(`*Tools:* ${tools.join(", ")}`);
      if (parts.length) lines.push("### Assistant", "", parts.join("\n\n"), "");
    } else if (type === "GENERIC") {
      const content = String(row.content ?? "").trim();
      if (!content || isAgyToolDumpContent(content)) continue;
      if (content.length <= 4000) {
        lines.push("### Assistant", "", content, "");
      }
    }
  }

  if (!worktreePath) {
    const joined = lines.join("\n");
    const cmdOut = joined.match(
      /Command output:\n(\/[^\r\n]+)/,
    )?.[1];
    if (cmdOut) worktreePath = cmdOut.trim();
  }

  return { markdown: lines.join("\n").trim(), worktreePath };
}

function tryLocateAgy(
  sessionId: string,
  accounts: AccountSpec[],
  paths: HungryPaths,
): LocatedProviderSession | null {
  if (!AGY_CONVERSATION_ID_RE.test(sessionId)) return null;

  for (const { root, accountId } of antigravityCliRoots(accounts, paths)) {
    const transcriptFile = agyTranscriptPath(root, sessionId);
    const dbFile = agyConversationDbPath(root, sessionId);
    if (!existsSync(transcriptFile) && !existsSync(dbFile)) continue;

    let markdown = "";
    let worktreePath: string | null = null;
    if (existsSync(transcriptFile)) {
      const parsed = agyTranscriptJsonlToMarkdown(
        readFileSync(transcriptFile, "utf8"),
      );
      markdown = parsed.markdown;
      worktreePath = parsed.worktreePath;
    }
    if (!markdown) {
      continue;
    }

    const title =
      parseAgyAnnotationTitle(
        join(root, "annotations", `${sessionId}.pbtxt`),
      ) ?? null;

    return {
      sessionId,
      sourceCli: "agy",
      accountId,
      worktreePath,
      title,
      transcriptMarkdown: markdown,
    };
  }
  return null;
}

function tryLocateGrok(
  sessionId: string,
  accounts: AccountSpec[],
  paths: HungryPaths,
): LocatedProviderSession | null {
  const bin = resolveUpstreamBinary(HARNESS_BINARY_NAMES.grok, paths.shimsDir);
  if (!bin) return null;

  for (const account of accounts) {
    if (account.cli !== "grok" || !account.enabled) continue;
    const env = probeEnvForAccount(account, paths);
    const profileDir = accountProfileDir(account, paths);
    const exportArgs = [
      "export",
      sessionId,
      "--leader-socket",
      join(profileDir, "leader.sock"),
    ];
    const md = tryExecCapture(bin, exportArgs, env);
    if (!md) continue;
    return {
      sessionId,
      sourceCli: "grok",
      accountId: account.id,
      worktreePath: null,
      title: null,
      transcriptMarkdown: md,
    };
  }
  return null;
}

export function locateProviderSession(
  config: HungryConfig,
  paths: HungryPaths,
  sessionId: string,
  opts?: { cli?: HarnessId },
): LocatedProviderSession | null {
  const id = sessionId.trim();
  if (!id) return null;
  const accounts = config.accounts.filter((a) => a.enabled);
  const probes: Array<LocatedProviderSession | null> = [];

  // OpenCode ids are `ses_…`, and asking it for a UUID can stall for a long time.
  if (!AGY_CONVERSATION_ID_RE.test(id)) {
    probes.push(tryLocateOpencode(id, accounts, paths));
  }
  probes.push(tryLocateClaude(id, accounts, paths));
  probes.push(tryLocateGrok(id, accounts, paths));
  probes.push(tryLocateAgy(id, accounts, paths));

  const hits = probes.filter((p): p is LocatedProviderSession => p !== null);
  if (hits.length === 0) return null;

  const byKey = new Map<string, LocatedProviderSession>();
  for (const h of hits) {
    byKey.set(`${h.sourceCli}:${h.sessionId}`, h);
  }
  let unique = [...byKey.values()];
  // `cli` never narrows the search; it only settles an id that two harnesses share.
  const wanted = unique.filter((u) => u.sourceCli === opts?.cli);
  if (unique.length > 1 && wanted.length > 0) unique = wanted;
  if (unique.length > 1) {
    const detail = unique
      .map((u) => `${u.sourceCli}${u.accountId ? ` (${u.accountId})` : ""}`)
      .join(", ");
    throw new Error(
      `Session "${id}" matched multiple providers (${detail}). Pass a more specific id or narrow with --cli.`,
    );
  }
  return unique[0]!;
}

export function buildImportedSessionMarkdown(
  located: LocatedProviderSession,
  maxChars = DEFAULT_MAX_TRANSCRIPT_CHARS,
): string {
  const header = [
    `# Imported agent session`,
    ``,
    `- **Session id:** \`${located.sessionId}\``,
    `- **Source harness:** ${located.sourceCli}`,
    located.accountId ? `- **Source account:** ${located.accountId}` : null,
    located.title ? `- **Title:** ${located.title}` : null,
    located.worktreePath ? `- **Worktree:** ${located.worktreePath}` : null,
    ``,
    `## Transcript`,
    ``,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  const body = truncateMarkdown(located.transcriptMarkdown, maxChars);
  return `${header}${body}\n`;
}

export function writeImportedSessionHandoff(
  paths: HungryPaths,
  sessionId: string,
  markdown: string,
): string {
  mkdirSync(paths.handoffsDir, { recursive: true });
  const safe = toSafeFileSlug(sessionId).slice(0, 64);
  const file = join(paths.handoffsDir, `imported-session-${safe}.md`);
  writeFileSync(file, markdown, "utf8");
  return file;
}

/** Resolve default OpenCode DB path (for diagnostics). */
export function resolveOpencodeDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(opencodeDataDir(env), "opencode.db");
}