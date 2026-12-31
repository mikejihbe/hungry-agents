import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { expandTilde, type HungryPaths, toSafeFileSlug } from "../paths.js";
import { codexHome, grokEnv, unsignedEnv } from "../harness/account-home.js";
import { HARNESS_FOOTPRINT } from "../launch/harness-footprint.js";
import { isModelPattern, modelPatternRegExp } from "../config/models.js";
import { commandFor, findBinary } from "../harness/find-binary.js";
import {
  type AccountSpec,
  type CapabilityTier,
  HARNESS_BINARY_NAMES,
  type HarnessId,
  type HungryConfig,
} from "../types.js";
import { parseJsonLines } from "../jsonl.js";

export interface LocatedProviderSession {
  sessionId: string;
  sourceCli: HarnessId;
  /** Hungry Agents account that owns the profile used to reach this session (if known). */
  accountId: string | null;
  worktreePath: string | null;
  /** What the session was last running on, when its transcript says. */
  model?: string | undefined;
  effort?: string | undefined;
  title: string | null;
  /** Markdown transcript body (without outer wrapper). */
  transcriptMarkdown: string;
}

const MAX_TRANSCRIPT_CHARS = 350_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isLikelyHungryLeaseId(id: string): boolean {
  return UUID_RE.test(id.trim());
}

/** What `opencode` or `grok` prints for an export, run as this account. */
function runExport(
  cli: "opencode" | "grok",
  args: string[],
  account: AccountSpec | undefined,
  paths: HungryPaths,
): string | null {
  const binary = findBinary(HARNESS_BINARY_NAMES[cli]);
  if (!binary) return null;
  const env = unsignedEnv();
  if (account) {
    if (cli === "grok") {
      Object.assign(env, grokEnv(account), { CLAUDE_CONFIG_DIR: dirname(HARNESS_FOOTPRINT.grok.installed(paths).settings.path) });
    } else {
      env["OPENCODE_CONFIG_DIR"] = account.profile_dir;
    }
    Object.assign(env, account.env);
  }
  try {
    const out = execFileSync(...commandFor(binary, args), {
      env,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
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

interface Turn {
  role: "User" | "Assistant";
  parts: (string | null | undefined | false)[];
}

function turnsToMarkdown(turns: Turn[]): string {
  return turns
    .map(({ role, parts }) => ({ role, text: parts.filter(Boolean).join("\n\n") }))
    .filter((turn) => turn.text)
    .map((turn) => `### ${turn.role}\n\n${turn.text}\n`)
    .join("\n")
    .trim();
}

interface OpenCodeExport {
  info?: { title?: string; location?: { directory?: string } };
  messages?: { type?: string; text?: string; content?: { type?: string; text?: string }[] }[];
}

export function opencodeExportToMarkdown(rawJson: string): string {
  const { info, messages = [] } = JSON.parse(rawJson) as OpenCodeExport;
  const header = [
    info?.title && `**Title:** ${info.title}`,
    info?.location?.directory && `**Directory:** ${info.location.directory}`,
  ].filter(Boolean);
  const turns = messages
    .filter((message) => message.type === "user" || message.type === "assistant")
    .map((message): Turn => {
      const blocks = (message.content ?? []).map((block) => {
        const text = block.text?.trim();
        if (!text) return null;
        if (block.type === "reasoning") return `(reasoning) ${text}`;
        return block.type === "text" ? text : null;
      });
      return { role: message.type === "user" ? "User" : "Assistant", parts: [message.text?.trim(), ...blocks] };
    });
  return [header.join("\n"), turnsToMarkdown(turns)].filter(Boolean).join("\n\n");
}

export function claudeJsonlToMarkdown(filePath: string): string {
  const rows = parseJsonLines(readFileSync(filePath, "utf8"));
  return turnsToMarkdown(
    rows
      .filter((row) => row["type"] === "user" || row["type"] === "assistant")
      .map((row) => {
        const content = (row["message"] as { content?: unknown } | undefined)?.content;
        const blocks = (Array.isArray(content) ? content : []) as ({ type?: string; text?: string } | null)[];
        return {
          role: row["type"] === "user" ? "User" : "Assistant",
          parts:
            typeof content === "string"
              ? [content.trim()]
              : blocks.map((block) => block?.type === "text" && block.text?.trim()),
        };
      }),
  );
}

function findFile(dir: string, matches: (name: string) => boolean, depth: number): string | null {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const hit = entries.find((entry) => matches(entry.name) && !entry.isDirectory());
  if (hit) return join(dir, hit.name);
  if (depth === 0) return null;
  for (const entry of entries) {
    // Profiles share folders by symlink, so follow those too.
    if (entry.isFile()) continue;
    const found = findFile(join(dir, entry.name), matches, depth - 1);
    if (found) return found;
  }
  return null;
}

type Locate = (sessionId: string, accounts: AccountSpec[], paths: HungryPaths) => LocatedProviderSession | null;

const locateOpencode: Locate = (sessionId, accounts, paths) => {
  // OpenCode ids are `ses_…`, and asking it for a UUID can stall for a long time.
  if (UUID_RE.test(sessionId)) return null;
  const account = accounts.find((a) => a.cli === "opencode");
  const raw = runExport("opencode", ["session", "export", sessionId], account, paths);
  if (!raw) return null;
  try {
    const { info } = JSON.parse(raw) as OpenCodeExport;
    return {
      sessionId,
      sourceCli: "opencode",
      accountId: account?.id ?? null,
      worktreePath: info?.location?.directory ?? null,
      title: info?.title ?? null,
      transcriptMarkdown: opencodeExportToMarkdown(raw),
    };
  } catch {
    return null;
  }
};

const locateClaude: Locate = (sessionId, accounts) => {
  const claudeAccounts = accounts.filter((a) => a.cli === "claude");
  const personalDir = join(homedir(), ".claude");
  const profileDirs = new Set([...claudeAccounts.map((a) => a.profile_dir), personalDir]);
  for (const profileDir of profileDirs) {
    const jsonl = findFile(join(profileDir, "projects"), (name) => name === `${sessionId}.jsonl`, 8);
    if (!jsonl) continue;
    const transcriptMarkdown = claudeJsonlToMarkdown(jsonl);
    if (!transcriptMarkdown) return null;
    const owner =
      claudeAccounts.find((a) => a.profile_dir === profileDir) ??
      // An unmanaged session belongs to the only account there is, if there is only one.
      (claudeAccounts.length === 1 ? claudeAccounts[0] : undefined);
    return {
      sessionId,
      sourceCli: "claude",
      accountId: owner?.id ?? null,
      worktreePath: readClaudeSessionCwd(jsonl) ?? decodeClaudeProjectsPath(jsonl),
      ...readClaudeSessionModel(jsonl),
      title: readClaudeSessionTitle(jsonl),
      transcriptMarkdown,
    };
  }
  return null;
};

/** The name claude shows for a session: the user's, else the generated one. */
export function readClaudeSessionTitle(jsonlPath: string): string | null {
  const titleLines = readFileSync(jsonlPath, "utf8").split("\n").filter((line) => line.includes('-title"'));
  const titles = parseJsonLines(titleLines.join("\n")) as { aiTitle?: string; customTitle?: string }[];
  return titles.findLast((t) => t.customTitle)?.customTitle ?? titles.findLast((t) => t.aiTitle)?.aiTitle ?? null;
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
export function readClaudeSessionModel(jsonlPath: string): Pick<LocatedProviderSession, "model" | "effort"> {
  type Reply = { type?: string; isSidechain?: boolean; effort?: string; message?: { model?: string } };
  const last = (parseJsonLines(readFileSync(jsonlPath, "utf8")) as Reply[]).findLast(
    // A model in angle brackets, such as `<synthetic>`, is Claude Code's own message.
    (row) => row.type === "assistant" && !row.isSidechain && row.message?.model && !row.message.model.startsWith("<"),
  );
  if (!last) return {};
  return { model: last.message!.model, ...(last.effort ? { effort: last.effort } : {}) };
}

interface CodexPayload {
  type?: string;
  role?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  content?: { text?: string }[];
}

function codexTurn({ type, role, content }: CodexPayload): Turn[] {
  if (type !== "message" || (role !== "user" && role !== "assistant")) return [];
  // Codex adds its own user messages, each wrapped in a tag.
  const parts = (content ?? []).map((block) => block.text?.trim()).filter((t) => !t?.startsWith("<"));
  return [{ role: role === "user" ? "User" : "Assistant", parts }];
}

export function codexRolloutToMarkdown(rawJsonl: string): {
  markdown: string;
  worktreePath: string | null;
  model?: string;
  effort?: string;
} {
  let worktreePath: string | null = null;
  let ran: { model?: string; effort?: string } = {};
  const turns = parseJsonLines(rawJsonl).flatMap((row): Turn[] => {
    const payload = (row["payload"] ?? {}) as CodexPayload;
    if (row["type"] === "response_item") return codexTurn(payload);
    if (row["type"] === "session_meta") worktreePath ??= payload.cwd ?? null;
    if (row["type"] === "turn_context" && payload.model) {
      ran = { model: payload.model, ...(payload.effort ? { effort: payload.effort } : {}) };
    }
    return [];
  });
  return { markdown: turnsToMarkdown(turns), worktreePath, ...ran };
}

const locateCodex: Locate = (sessionId, accounts) => {
  if (!UUID_RE.test(sessionId)) return null;
  const homes = new Map<string, string | null>(
    accounts.filter((a) => a.cli === "codex").map((a) => [codexHome(a), a.id]),
  );
  homes.set(join(homedir(), ".codex"), homes.get(join(homedir(), ".codex")) ?? null);
  for (const [home, accountId] of homes) {
    const rollout = findFile(join(home, "sessions"), (name) => name.endsWith(`-${sessionId}.jsonl`), 3);
    if (!rollout) continue;
    const { markdown, ...facts } = codexRolloutToMarkdown(readFileSync(rollout, "utf8"));
    if (!markdown) continue;
    return { sessionId, sourceCli: "codex", accountId, title: null, transcriptMarkdown: markdown, ...facts };
  }
  return null;
};

/** The tier whose configured model is this one, e.g. "claude-opus-5-5" → opus. */
export function tierForModel(
  accounts: AccountSpec[],
  cli: HarnessId,
  model: string,
): CapabilityTier | null {
  for (const account of accounts) {
    if (account.cli !== cli) continue;
    for (const [tier, spec] of Object.entries(account.models)) {
      const configured = spec?.model;
      if (!configured) continue;
      const same = isModelPattern(configured)
        ? modelPatternRegExp(configured).test(model)
        : model.includes(configured);
      if (same) return tier as CapabilityTier;
    }
  }
  return null;
}

export function decodeClaudeProjectsPath(jsonlPath: string): string | null {
  const encoded = jsonlPath.match(/\/projects\/-([^/]*)/)?.[1];
  return encoded === undefined ? null : `/${encoded.replace(/-/g, "/")}`;
}

/** Where Antigravity may keep conversations, and the account each place belongs to. */
function agyRoots(accounts: AccountSpec[]): Map<string, string | null> {
  const roots = new Map<string, string | null>([[join(homedir(), ".gemini", "antigravity-cli"), null]]);
  for (const account of accounts.filter((a) => a.cli === "agy")) {
    const profileDir = account.profile_dir;
    const geminiHome = account.env["GEMINI_HOME"]?.trim();
    for (const parent of [profileDir, join(profileDir, ".gemini"), geminiHome && expandTilde(geminiHome)]) {
      const root = parent && join(parent, "antigravity-cli");
      if (root && !roots.has(root)) roots.set(root, account.id);
    }
  }
  return roots;
}

export function parseAgyAnnotationTitle(annotationPath: string): string | null {
  if (!existsSync(annotationPath)) return null;
  const title = readFileSync(annotationPath, "utf8").match(/title:"((?:\\.|[^"\\])*)"/)?.[1];
  return title?.replace(/\\"/g, '"').trim() || null;
}

function isAgyToolDump(content: string): boolean {
  return (
    content.includes("Showing lines ") || content.includes("Command output:") || content.startsWith("Created At:")
  );
}

export function agyTranscriptJsonlToMarkdown(rawJsonl: string): {
  markdown: string;
  worktreePath: string | null;
} {
  let worktreePath: string | null = null;
  const turns = parseJsonLines(rawJsonl).flatMap((row): Turn[] => {
    const content = String(row["content"] ?? "").trim();
    switch (row["type"]) {
      case "USER_INPUT":
      case "USER_EXPLICIT":
        worktreePath ??= content.match(/Command output:\s*(\/(?:Users|home)[^\r\n]+)/i)?.[1]?.trim() ?? null;
        return [
          {
            role: "User",
            parts: [content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)?.[1]?.trim() || content],
          },
        ];
      case "PLANNER_RESPONSE": {
        const calls = Array.isArray(row["tool_calls"]) ? (row["tool_calls"] as { name?: string }[]) : [];
        const tools = calls.map((call) => call.name).filter(Boolean);
        return [
          {
            role: "Assistant",
            parts: [String(row["thinking"] ?? "").trim(), tools.length > 0 && `*Tools:* ${tools.join(", ")}`],
          },
        ];
      }
      case "GENERIC":
        return isAgyToolDump(content) || content.length > 4000 ? [] : [{ role: "Assistant", parts: [content] }];
      default:
        return [];
    }
  });
  const markdown = turnsToMarkdown(turns);
  worktreePath ??= markdown.match(/Command output:\n(\/[^\r\n]+)/)?.[1]?.trim() ?? null;
  return { markdown, worktreePath };
}

const locateAgy: Locate = (sessionId, accounts) => {
  if (!UUID_RE.test(sessionId)) return null;
  for (const [root, accountId] of agyRoots(accounts)) {
    const transcript = join(root, "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
    if (!existsSync(transcript)) continue;
    const { markdown, worktreePath } = agyTranscriptJsonlToMarkdown(readFileSync(transcript, "utf8"));
    if (!markdown) continue;
    return {
      sessionId,
      sourceCli: "agy",
      accountId,
      worktreePath,
      title: parseAgyAnnotationTitle(join(root, "annotations", `${sessionId}.pbtxt`)),
      transcriptMarkdown: markdown,
    };
  }
  return null;
};

const locateGrok: Locate = (sessionId, accounts, paths) => {
  for (const account of accounts.filter((a) => a.cli === "grok")) {
    const leaderSocket = join(account.profile_dir, "leader.sock");
    const markdown = runExport("grok", ["export", sessionId, "--leader-socket", leaderSocket], account, paths);
    if (!markdown) continue;
    return {
      sessionId,
      sourceCli: "grok",
      accountId: account.id,
      worktreePath: null,
      title: null,
      transcriptMarkdown: markdown,
    };
  }
  return null;
};

const LOCATORS: Partial<Record<HarnessId, Locate>> = {
  opencode: locateOpencode,
  claude: locateClaude,
  grok: locateGrok,
  agy: locateAgy,
  codex: locateCodex,
};

export function locateProviderSession(
  config: HungryConfig,
  paths: HungryPaths,
  sessionId: string,
  /** `cliFirst` takes a find on `cli` without asking the other harnesses, which can be slow. */
  opts?: { cli?: HarnessId | undefined; cliFirst?: boolean },
): LocatedProviderSession | null {
  const id = sessionId.trim();
  if (!id) return null;
  const accounts = config.accounts.filter((a) => a.enabled);
  const first = opts?.cliFirst && opts.cli ? LOCATORS[opts.cli] : undefined;
  const own = first?.(id, accounts, paths);
  if (own) return own;
  const found = Object.values(LOCATORS)
    .filter((locate) => locate !== first)
    .map((locate) => locate(id, accounts, paths))
    .filter((session) => session !== null);
  if (found.length <= 1) return found[0] ?? null;

  // `cli` never narrows the search; it only settles an id that two harnesses share.
  const wanted = found.find((session) => session.sourceCli === opts?.cli);
  if (wanted) return wanted;
  const detail = found.map((s) => `${s.sourceCli}${s.accountId ? ` (${s.accountId})` : ""}`).join(", ");
  throw new Error(
    `Session "${id}" matched multiple providers (${detail}). Pass a more specific id or narrow with --cli.`,
  );
}

export function buildImportedSessionMarkdown(located: LocatedProviderSession): string {
  const facts = [
    `- **Session id:** \`${located.sessionId}\``,
    `- **Source harness:** ${located.sourceCli}`,
    located.accountId && `- **Source account:** ${located.accountId}`,
    located.title && `- **Title:** ${located.title}`,
    located.worktreePath && `- **Worktree:** ${located.worktreePath}`,
  ].filter(Boolean);
  const body = truncateMarkdown(located.transcriptMarkdown, MAX_TRANSCRIPT_CHARS);
  return `# Imported agent session\n\n${facts.join("\n")}\n\n## Transcript\n${body}\n`;
}

export function writeImportedSessionHandoff(paths: HungryPaths, sessionId: string, markdown: string): string {
  mkdirSync(paths.handoffsDir, { recursive: true });
  const file = join(paths.handoffsDir, `imported-session-${toSafeFileSlug(sessionId).slice(0, 64)}.md`);
  writeFileSync(file, markdown, "utf8");
  return file;
}
