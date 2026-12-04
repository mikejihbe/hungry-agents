import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { HungryConfig } from "../types.js";
import { gitConfigGet, gitOutput } from "../git/exec.js";
import { normalizeOriginUrl } from "./origin.js";
import { normalizeTagArray, parseTagList } from "./scope.js";

export const REPO_SCOPE_FILENAME = ".hungry-agents.toml";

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

function parseTagsField(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return normalizeTagArray(raw.map((t) => String(t)));
}

function loadRepoScopeFile(toplevel: string): string[] {
  const path = join(toplevel, REPO_SCOPE_FILENAME);
  if (!existsSync(path)) return [];
  try {
    const parsed = parseToml(readFileSync(path, "utf8")) as Record<string, unknown>;
    return parseTagsField(parsed.tags);
  } catch {
    return [];
  }
}

function globalTagsForOrigin(
  config: HungryConfig,
  originId: string | null,
): { tags: string[]; source: string | null } {
  const proj = originId
    ? config.projects.find((p) => p.origin === originId)
    : undefined;
  if (!proj) return { tags: [], source: null };
  return { tags: [...proj.tags], source: "config.projects" };
}

export function resolveProjectScope(
  cwd: string,
  config: HungryConfig,
): ProjectScope {
  const toplevel = gitOutput(cwd, ["rev-parse", "--show-toplevel"]);

  if (!toplevel) {
    return {
      cwd,
      is_git_repo: false,
      toplevel: null,
      common_dir: null,
      origin_url: null,
      origin_id: null,
      upstream_url: null,
      tags: [],
      tag_sources: [],
      path_fallback: true,
    };
  }

  const originUrl = gitConfigGet(cwd, "remote.origin.url");
  const upstreamUrl = gitConfigGet(cwd, "remote.upstream.url");
  const originId = originUrl ? normalizeOriginUrl(originUrl) : null;

  const tagSources: string[] = [];
  const repoTags = loadRepoScopeFile(toplevel);
  let tags = repoTags;
  if (repoTags.length > 0) {
    tagSources.push(REPO_SCOPE_FILENAME);
  } else {
    const global = globalTagsForOrigin(config, originId);
    tags = global.tags;
    if (global.source) tagSources.push(global.source);
  }

  return {
    cwd,
    is_git_repo: true,
    toplevel,
    common_dir: gitOutput(cwd, ["rev-parse", "--git-common-dir"]),
    origin_url: originUrl,
    origin_id: originId,
    upstream_url: upstreamUrl,
    tags,
    tag_sources: tagSources,
    path_fallback: false,
  };
}

export function writeRepoScopeTags(toplevel: string, tags: string[]): string {
  const path = join(toplevel, REPO_SCOPE_FILENAME);
  const normalized = parseTagList(tags.join(","));
  const lines = [
    "# hungry-agents project scope (safe to commit)",
    "version = 1",
    "",
    `tags = [${normalized.map((t) => JSON.stringify(t)).join(", ")}]`,
    "",
  ];
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, lines.join("\n"), "utf8");
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return path;
}