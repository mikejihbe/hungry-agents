/**
 * Pointing a harness at an account folder must not hide what the user set up.
 * Each harness is launched through the shim with a filled-in home, and every
 * file is then looked for where that harness would read it.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "smol-toml";
import { planCursorIsolation } from "../src/launch/cursor-isolation.js";
import type { AccountSpec, HarnessId } from "../src/types.js";
import { sandbox } from "./helpers.js";

interface Launched {
  args: string[];
  env: Record<string, string>;
  /** The account's config folder. */
  dir: string;
  /** The user's real home. */
  home: string;
}

/** A file the user wrote, and how the session gets it: linked as is unless `seen` says otherwise. */
interface UserFile {
  path: string;
  text?: string;
  seen?: (launched: Launched) => void;
}

const read = (file: string) => readFileSync(file, "utf8");
const toml = (file: string) => parse(read(file)) as { ui?: { yolo?: boolean }; personality?: string };
const hook = (command: string) => ({ hooks: [{ type: "command", command }] });
const linked = (...paths: string[]): UserFile[] => paths.map((path) => ({ path }));
const DIRS = ["rules/r.md", "skills/s/SKILL.md", "agents/a.md", "commands/c.md"];

interface Harness {
  /** The CLI's binary, when it is not the harness id. */
  binary?: string;
  /** What signing in set on the account. */
  setup?: (account: AccountSpec) => void;
  /** Under the user's home. */
  folder: string;
  /** The same folder inside the account's profile. */
  dir: string;
  files: UserFile[];
}

const HARNESSES: Record<HarnessId, Harness> = {
  claude: {
    folder: ".claude",
    dir: "",
    files: [
      ...linked(...DIRS, "output-styles/o.md", "themes/t.json", "keybindings.json"),
      {
        path: "CLAUDE.md",
        seen: ({ dir }) => assert.match(read(join(dir, "CLAUDE.md")), /@~\/\.claude\/CLAUDE\.md/),
      },
      {
        path: "settings.json",
        text: JSON.stringify({ model: "mine", hooks: { Stop: [hook("my-hook")] } }),
        seen: ({ args }) => {
          const settings = JSON.parse(read(args[args.indexOf("--settings") + 1]!));
          assert.deepEqual([settings.model, settings.hooks.Stop], ["mine", [hook("my-hook")]]);
        },
      },
    ],
  },
  grok: {
    folder: ".grok",
    dir: "grok",
    files: [
      ...linked(...DIRS, "AGENTS.md", "hooks/mine.json", "installed-plugins/p/plugin.json", "personas/p.toml"),
      ...linked("roles/r.toml", "workflows/w.md", "keybindings.toml", "lsp.json", "pager.toml", "sandbox.toml"),
      {
        path: "config.toml",
        text: "[ui]\nyolo = true\n",
        seen: ({ dir }) => assert.equal(toml(join(dir, "config.toml")).ui?.yolo, true),
      },
    ],
  },
  codex: {
    folder: ".codex",
    dir: "codex",
    files: [
      ...linked(...DIRS, "AGENTS.md", "prompts/p.md", "themes/t.tmTheme", "plugins/cache/market/plugin.json"),
      {
        path: "config.toml",
        text: 'personality = "dry"\n[[hooks.PreToolUse]]\nhooks = [{ type = "command", command = "inline-hook" }]\n',
        seen: ({ dir }) => {
          assert.equal(toml(join(dir, "hungry-agents.config.toml")).personality, "dry");
          assert.match(read(join(dir, "hooks.json")), /"inline-hook"/);
        },
      },
      {
        path: "hooks.json",
        text: JSON.stringify({ hooks: { Stop: [hook("my-hook")] } }),
        seen: ({ dir }) => assert.deepEqual(JSON.parse(read(join(dir, "hooks.json"))).hooks.Stop[0], hook("my-hook")),
      },
    ],
  },
  // A named cursor account on macOS signs in under a home of its own.
  cursor: {
    binary: "cursor-agent",
    setup: (account) => Object.assign(account.env, planCursorIsolation(account.profile_dir!, "darwin").env),
    folder: ".cursor",
    dir: "home/.cursor",
    files: [
      ...linked(...DIRS, "hooks.json", "mcp.json", "statusline.sh", "hooks/h.sh"),
      ...linked("plugins/cache/m/plugin.json", "plugins/local/p/plugin.json", "plugins/marketplaces/m.json"),
      ...["permissions.json", "sandbox.json"].map((path) => ({
        path,
        seen: ({ dir, home }: Launched) =>
          assert.equal(realpathSync(join(dir, "../.config/cursor", path)), realpathSync(join(home, ".cursor", path))),
      })),
      {
        path: "cli-config.json",
        text: JSON.stringify({ editor: { vimMode: true }, authInfo: { email: "other" } }),
        seen: ({ dir }) =>
          assert.deepEqual(JSON.parse(read(join(dir, "../.config/cursor/cli-config.json"))), {
            editor: { vimMode: true },
          }),
      },
    ],
  },
  // These two read their global config wherever the account is, so the launch must not move it.
  agy: { folder: ".gemini", dir: "", files: [globalFile("settings.json")] },
  opencode: { folder: ".config/opencode", dir: "", files: [globalFile("opencode.json")] },
};

function globalFile(path: string): UserFile {
  return {
    path,
    text: "{}",
    seen: ({ env, home }) => assert.deepEqual([env["HOME"], env["XDG_CONFIG_HOME"]], [home, process.env["XDG_CONFIG_HOME"]]),
  };
}

const FAKE_CLI = (log: string) => `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "app-server") {
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id } = JSON.parse(line);
    if (id !== undefined) process.stdout.write(JSON.stringify({ id, result: { data: [] } }) + "\\n");
  });
} else {
  fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: process.env }));
}
`;

describe("the user's own setup reaches an account", () => {
  for (const [cli, { binary = cli, setup, folder, dir, files }] of Object.entries(HARNESSES)) {
    // Cursor accounts move HOME only on macOS, so elsewhere there is nothing to share into.
    it(cli, { skip: cli === "cursor" && process.platform !== "darwin" }, () => {
      const s = sandbox();
      const account = s.account(`${cli}:a`);
      setup?.(account);
      s.save();
      // OpenCode has no quota windows, only a health probe.
      const windows = account.windows.length ? account.windows.map((w) => w.id) : ["__health__"];
      s.quota(account.id, Object.fromEntries(windows.map((id) => [id, [0.1, 1]])));
      const log = join(s.tmp, "launch.json");
      s.fakeCli(binary, FAKE_CLI(log));
      for (const file of files) {
        const path = join(s.tmp, folder, file.path);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, file.text ?? file.path);
      }

      // `-p` means print for some of these and profile for codex.
      const headless = cli === "codex" ? "exec" : cli === "opencode" ? "run" : "-p";
      const result = s.run("session", ["--cli", cli, "--", headless, "hi"]);
      assert.equal(result.status, 0, result.stderr);

      const launched = { ...JSON.parse(read(log)), dir: join(account.profile_dir!, dir), home: s.tmp } as Launched;
      for (const file of files) {
        const mine = join(s.tmp, folder, file.path);
        assert.ok(existsSync(mine) && read(mine) === (file.text ?? file.path), `${file.path} was rewritten`);
        if (file.seen) file.seen(launched);
        else assert.equal(realpathSync(join(launched.dir, file.path)), realpathSync(mine), file.path);
      }
    });
  }
});
