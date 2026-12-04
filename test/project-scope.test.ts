import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeOriginUrl } from "../src/project/origin.js";
import {
  anyAccountTagged,
  evaluateAccountScope,
  parseTagList,
} from "../src/project/scope.js";
import { createEmptyConfig } from "../src/config/schema.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import type { ProjectScope } from "../src/project/resolve.js";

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

  it("matches accounts to projects by tag intersection", () => {
    const cfg = createEmptyConfig();
    const work = buildDefaultAccountSpec({
      cli: "claude",
      name: "work",
      defaults: cfg.defaults,
    });
    work.tags = ["work"];
    const personal = buildDefaultAccountSpec({
      cli: "claude",
      name: "personal",
      defaults: cfg.defaults,
    });
    personal.tags = ["personal"];

    const project: ProjectScope = {
      cwd: "/repo",
      is_git_repo: true,
      toplevel: "/repo",
      common_dir: "/repo/.git",
      origin_url: "git@github.com:acme/app.git",
      origin_id: "github.com/acme/app",
      upstream_url: null,
      tags: ["work"],
      tag_sources: [".hungry-agents.toml"],
      path_fallback: false,
    };

    assert.equal(
      evaluateAccountScope(work, project, cfg.defaults, true).eligible,
      true,
    );
    assert.equal(
      evaluateAccountScope(personal, project, cfg.defaults, true).eligible,
      false,
    );
    assert.equal(
      evaluateAccountScope(personal, project, cfg.defaults, true)
        .reason?.includes("do not match"),
      true,
    );
  });

  it("untagged project + tagged accounts defaults to untagged accounts only", () => {
    const cfg = createEmptyConfig();
    const untagged = buildDefaultAccountSpec({
      cli: "claude",
      name: "pool",
      defaults: cfg.defaults,
    });
    const work = buildDefaultAccountSpec({
      cli: "claude",
      name: "work",
      defaults: cfg.defaults,
    });
    work.tags = ["work"];
    assert.equal(anyAccountTagged([untagged, work]), true);

    const project: ProjectScope = {
      cwd: "/repo",
      is_git_repo: true,
      toplevel: "/repo",
      common_dir: null,
      origin_url: null,
      origin_id: null,
      upstream_url: null,
      tags: [],
      tag_sources: [],
      path_fallback: false,
    };

    assert.equal(
      evaluateAccountScope(untagged, project, cfg.defaults, true).eligible,
      true,
    );
    assert.equal(
      evaluateAccountScope(work, project, cfg.defaults, true).eligible,
      false,
    );
  });

  it("parseTagList normalizes and dedupes", () => {
    assert.deepEqual(parseTagList(" Work, personal ,work "), [
      "work",
      "personal",
    ]);
  });
});