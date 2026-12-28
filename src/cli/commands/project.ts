import { saveConfig } from "../../config/schema.js";
import { normalizeOriginUrl } from "../../project/origin.js";
import { REPO_SCOPE_FILENAME, resolveProjectScope, writeRepoScopeTags } from "../../project/resolve.js";
import { parseTagList } from "../../project/scope.js";
import { type Command, command, JSON_FLAG, option, say, sayJson } from "../command.js";

export const PROJECT_COMMANDS: Record<string, Command> = {
  project: command({
    summary: "Decide which account tags a project may use",
    usage: ["project tags <show|set> ...", "project origin <list|set|rm> ..."],
    examples: ["project tags show", "project origin list"],
  }),

  "project tags": command({
    summary: "Tags for the current git repository",
    usage: ["project tags show [--json]", "project tags set <tags>"],
    examples: ["project tags show", "project tags set work"],
  }),

  "project tags show": command({
    summary: "Show this repository's tags and where they come from",
    usage: ["project tags show [--json]"],
    options: JSON_FLAG,
    examples: ["project tags show --json"],
    run({ config, values }) {
      const scope = resolveProjectScope(process.cwd(), config);
      if (values.json) return sayJson(scope);
      say(`Project scope (cwd=${scope.cwd}):`);
      say(`  git: ${scope.is_git_repo ? "yes" : "no"}  origin=${scope.origin_id ?? "(none)"}`);
      say(`  tags: [${scope.tags.join(", ")}]  sources: [${scope.tag_sources.join(", ")}]`);
    },
  }),

  "project tags set": command({
    summary: `Write ${REPO_SCOPE_FILENAME} in the repository root (commit it)`,
    usage: ["project tags set <tags>"],
    examples: ["project tags set work", "project tags set work,personal"],
    positionals: true,
    run({ config, positionals, required }) {
      // An empty list is allowed: it clears the tags.
      const tags = parseTagList(positionals[0] ?? required(0));
      const { toplevel } = resolveProjectScope(process.cwd(), config);
      if (!toplevel) throw new Error(`Not inside a git repository — cannot write ${REPO_SCOPE_FILENAME}`);
      say(`Wrote ${writeRepoScopeTags(toplevel, tags)}`);
    },
  }),

  "project origin": command({
    summary: "Tag projects by git origin, without committing a file",
    usage: [
      "project origin list [--json]",
      "project origin set <origin> --tags <t>",
      "project origin rm <origin>",
    ],
    examples: ["project origin list"],
  }),

  "project origin list": command({
    summary: "List origin tag rules",
    usage: ["project origin list [--json]"],
    options: JSON_FLAG,
    examples: ["project origin list --json"],
    run({ config, values }) {
      if (values.json) return sayJson(config.projects);
      if (config.projects.length === 0) say("No global project origins configured.");
      for (const p of config.projects) say(`  ${p.origin}  tags=[${p.tags.join(", ")}]`);
    },
  }),

  "project origin set": command({
    summary: "Add or replace the tags for a git origin",
    usage: ["project origin set <origin> --tags <t>"],
    options: { tags: option("<work,personal>", "Required") },
    examples: ["project origin set git@github.com:acme/app.git --tags work"],
    positionals: true,
    run({ paths, config, values, required }) {
      const typed = required(0);
      if (values.tags === undefined) throw new Error("project origin set requires --tags");
      const origin = normalizeOriginUrl(typed);
      if (!origin) throw new Error(`Could not normalize origin "${typed}"`);
      const entry = { origin, tags: parseTagList(values.tags) };
      const at = config.projects.findIndex((p) => p.origin === origin);
      config.projects.splice(at === -1 ? config.projects.length : at, 1, entry);
      saveConfig(config, paths);
      say(`Saved project origin ${origin} tags=[${entry.tags.join(", ")}]`);
    },
  }),

  "project origin rm": command({
    summary: "Remove the tags for a git origin",
    usage: ["project origin rm <origin>"],
    examples: ["project origin rm git@github.com:acme/app.git"],
    positionals: true,
    run({ paths, config, required }) {
      const typed = required(0);
      const origin = normalizeOriginUrl(typed) ?? typed.toLowerCase();
      const kept = config.projects.filter((p) => p.origin !== origin);
      if (kept.length === config.projects.length) throw new Error(`No project origin "${origin}" in config`);
      config.projects = kept;
      saveConfig(config, paths);
      say(`Removed project origin ${origin}`);
    },
  }),
};
