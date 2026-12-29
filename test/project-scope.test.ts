import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { normalizeOriginUrl } from "../src/project/origin.js";
import { anyAccountTagged, scopeConflict, parseTagList, type ProjectScope } from "../src/project/scope.js";
import { resolveProjectScope, writeRepoScopeTags } from "../src/project/resolve.js";
import { sandbox } from "./helpers.js";

describe("project scope", () => {
  it("normalizes SCP and HTTPS git origins", () => {
    assert.equal(
      normalizeOriginUrl("git@github.com:Telescope-Projects/hungry-agents.git"),
      "github.com/telescope-projects/hungry-agents",
    );
    assert.equal(
      normalizeOriginUrl("https://github.com/Telescope-Projects/hungry-agents"),
      "github.com/telescope-projects/hungry-agents",
    );
  });

  const project = (tags: string[]): ProjectScope => ({
    cwd: "/repo",
    is_git_repo: true,
    toplevel: "/repo",
    common_dir: "/repo/.git",
    origin_url: "git@github.com:acme/app.git",
    origin_id: "github.com/acme/app",
    upstream_url: null,
    tags,
    tag_sources: [],
    path_fallback: false,
  });

  it("matches accounts to projects by tag; an untagged project gets untagged accounts only", () => {
    const { account, config } = sandbox();
    const conflict = (id: string, tags: string[], projectTags: string[]) =>
      scopeConflict(account(id, { tags }), project(projectTags), config.defaults, true);
    assert.equal(conflict("claude:work", ["work"], ["work"]), null);
    assert.match(conflict("claude:personal", ["personal"], ["work"]) ?? "", /do not match/);
    assert.equal(conflict("claude:pool", [], []), null);
    assert.notEqual(conflict("claude:work2", ["work"], []), null);
    assert.equal(anyAccountTagged(config.accounts), true);
  });

  it("parseTagList normalizes and dedupes", () => {
    assert.deepEqual(parseTagList(" Work, personal ,work "), [
      "work",
      "personal",
    ]);
  });

  it("reads back the tags written into a repository", () => {
    const s = sandbox();
    assert.equal(spawnSync("git", ["init", "-q", s.tmp]).status, 0);
    writeRepoScopeTags(s.tmp, ["Work", "work"]);
    assert.deepEqual(resolveProjectScope(s.tmp, s.config).tags, ["work"]);
  });
});
