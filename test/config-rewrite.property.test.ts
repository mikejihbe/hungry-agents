import { HARNESS_FOOTPRINT } from "../src/launch/harness-footprint.js";
/** Properties of the files we rewrite, and above all of the user's own, which we must not. */
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, type symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import * as fc from "fast-check";
import { parse, stringify } from "smol-toml";
import { buildDefaultAccountSpec, buildDefaultWindowSpec } from "../src/config/mutate.js";
import { createEmptyConfig, loadConfig, saveConfig } from "../src/config/schema.js";
import { OUR_AGY_HOOK_SETS, ensureAgyProfileIntegration } from "../src/launch/agy-hooks.js";
import { ensureOpenCodeProviderConfig, prepareSessionLaunchConfig } from "../src/launch/profile-setup.js";
import { shareUserConfig } from "../src/launch/user-config.js";
import { saveSharedMcp, type SharedMcpServers, syncAgyMcp, syncGrokMcp } from "../src/mcp/shared.js";
import { type AccountSpec, CAPABILITY_TIERS, FOLDER_TRUST_MODES, HARNESS_IDS, PERMISSION_MODES } from "../src/types.js";
import { sandbox, tempDir, writeJson } from "./helpers.js";

// Each run may take a sandbox, and each sandbox adds an exit listener.
process.setMaxListeners(0);

/** Without undefined fields and prototypes, which do not reach a file. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

/** Every file and link under `dir` with what it holds, to compare before and after. */
function snapshot(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const files = readdirSync(dir, { recursive: true, withFileTypes: true });
  return Object.fromEntries(
    files.map((f) => {
      const path = join(f.parentPath, f.name);
      return [relative(dir, path), f.isFile() ? `${lstatSync(path).mode} ${readFileSync(path, "latin1")}` : f.isDirectory() ? "dir" : "link"];
    }),
  );
}

/** Any characters at all, or a dense mix of those that quoting and trimming get wrong. */
const text = fc.oneof(
  fc.string({ unit: "binary", maxLength: 30 }),
  fc.string({ unit: fc.constantFrom("a", " ", "\t", "\n", "\r", '"', "'", "\\", "#", "=", "["), maxLength: 8 }),
);
const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,5}$/);
/** Mostly from a few, so that the user's servers and the shared ones often have the same name. */
const serverName = fc.oneof(fc.constantFrom("a", "b"), name);
const table = fc.dictionary(fc.stringMatching(/^[A-Za-z][A-Za-z0-9_.-]{0,5}$/), fc.string({ unit: "grapheme", maxLength: 10 }), { maxKeys: 3, noNullPrototype: true });
const server = fc.oneof(
  fc.record({ url: fc.webUrl(), headers: table }, { requiredKeys: ["url"], noNullPrototype: true }),
  fc.record({ command: name, args: fc.array(fc.string({ unit: "grapheme", maxLength: 10 }), { maxLength: 3 }), env: table }, { requiredKeys: ["command"], noNullPrototype: true }),
);
const servers = fc.dictionary(serverName, server, { maxKeys: 3, noNullPrototype: true }) as fc.Arbitrary<SharedMcpServers>;

test("a config survives being saved and loaded, and saving it again changes nothing", async () => {
  const s = sandbox();
  // `~` is expanded on load, by design.
  const value = text.filter((v) => !v.startsWith("~"));
  const account = fc
    .record({
      cli: fc.constantFrom(...HARNESS_IDS),
      name,
      more: fc.record(
        {
          enabled: fc.boolean(),
          tags: fc.uniqueArray(name, { maxLength: 3 }),
          max_overage_usd: fc.option(fc.integer({ min: 0, max: 50_000 }).map((cents) => cents / 100)),
          max_concurrency: fc.integer({ min: 1, max: 50 }),
          permission_mode: fc.constantFrom(...PERMISSION_MODES),
          folder_trust: fc.constantFrom(...FOLDER_TRUST_MODES),
          env: fc.dictionary(fc.string({ unit: "grapheme", maxLength: 8 }), value, { maxKeys: 3, noNullPrototype: true }),
          extra_args: fc.array(text, { maxLength: 3 }),
        },
        { requiredKeys: [], noNullPrototype: true },
      ),
      extraWindow: fc.option(fc.tuple(name, fc.integer({ min: 1, max: 800 }), fc.integer({ min: 1, max: 100 }))),
    })
    .map(({ cli, name, more, extraWindow }): AccountSpec => {
      const spec = buildDefaultAccountSpec({ cli, name, defaults: createEmptyConfig().defaults, paths: s.paths });
      if (extraWindow) spec.windows.push(buildDefaultWindowSpec(extraWindow[0], extraWindow[1], extraWindow[2] / 100));
      return { ...spec, ...more };
    });
  const defaults = fc.record(
    {
      default_tier: fc.constantFrom(...CAPABILITY_TIERS),
      wrap_up_grace_calls: fc.integer({ min: 0, max: 20 }),
      cache_ttl_sec: fc.integer({ min: 0, max: 9_999 }),
      auto_discover_windows: fc.boolean(),
      permission_mode: fc.constantFrom(...PERMISSION_MODES),
      folder_trust: fc.constantFrom(...FOLDER_TRUST_MODES),
    },
    { requiredKeys: [], noNullPrototype: true },
  );
  const projects = fc.uniqueArray(name, { maxLength: 3 }).map((repos) => repos.map((repo) => ({ origin: `github.com/me/${repo}`, tags: ["work"] })));
  await fc.assert(
    fc.property(fc.uniqueArray(account, { selector: (a) => a.id, maxLength: 3 }), defaults, projects, (accounts, changed, projects) => {
      const config = { ...createEmptyConfig(), accounts, projects };
      Object.assign(config.defaults, changed);
      saveConfig(config, s.paths);
      const saved = readFileSync(s.paths.configFile, "utf8");
      const loaded = loadConfig(s.paths);
      assert.deepEqual(plain(loaded), plain(config));
      saveConfig(loaded, s.paths);
      assert.equal(readFileSync(s.paths.configFile, "utf8"), saved);
    }),
    { examples: [[[{ ...buildDefaultAccountSpec({ cli: "claude", name: "a", defaults: createEmptyConfig().defaults, paths: s.paths }), extra_args: [" "] }], {}, []]] },
  );
});

test("grok's config keeps the user's text around our block, and all of it once our servers go", async () => {
  const home = tempDir();
  const file = join(home, "config.toml");
  const userToml = fc
    .tuple(fc.array(fc.string({ unit: "grapheme", maxLength: 12 }).map((c) => `# ${c.replace(/[\r\n]/g, " ")}\n`), { maxLength: 2 }), table, servers)
    .map(([comments, settings, own]) => comments.join("") + stringify({ settings, ...(Object.keys(own).length ? { mcp_servers: own } : {}) }));
  await fc.assert(
    fc.property(userToml, fc.boolean(), fc.array(servers, { minLength: 1, maxLength: 3 }), (user, endsWithNewline, rounds) => {
      const original = endsWithNewline ? `${user.trimEnd()}\n` : user.trimEnd();
      writeFileSync(file, original);
      const own = plain(parse(original)) as unknown as { settings: unknown; mcp_servers?: SharedMcpServers };
      for (const shared of rounds) {
        syncGrokMcp(shared, home);
        const now = plain(parse(readFileSync(file, "utf8"))) as unknown as typeof own;
        assert.deepEqual(plain(now.settings), plain(own.settings));
        assert.deepEqual(Object.keys(now.mcp_servers ?? {}).sort(), Object.keys({ ...shared, ...own.mcp_servers }).sort());
        for (const [id, mine] of Object.entries(own.mcp_servers ?? {})) assert.deepEqual(now.mcp_servers![id], mine);
        for (const [id, s] of Object.entries(shared)) {
          if (own.mcp_servers?.[id]) continue;
          const { enabled, args, ...written } = plain(now.mcp_servers![id]!) as Record<string, unknown>;
          assert.equal(enabled, true);
          assert.deepEqual({ args: args ?? [], ...written }, plain({ args: [], ...s }));
        }
        const once = readFileSync(file, "utf8");
        syncGrokMcp(shared, home);
        assert.equal(readFileSync(file, "utf8"), once);
      }
      syncGrokMcp({}, home);
      // Our block needs a line of its own, so a missing last newline may be added.
      assert.equal(readFileSync(file, "utf8").replace(/\n$/, endsWithNewline ? "\n" : ""), original);
    }),
    {
      examples: [
        ['[settings]\n[mcp_servers.x]\nurl = "http://a.aa"\n', false, [{ x: { url: "http://a.aa" } }, {}]],
        ["[settings]\n", true, [{ a: { url: "http://a.aa" } }]],
      ],
    },
  );
});

test("agy's config keeps every server the user added, and gets back any we set aside", async () => {
  const dir = tempDir();
  const own = fc.dictionary(serverName, fc.oneof(fc.record({ serverUrl: fc.constantFrom("https://a.invalid", "https://b.invalid") }), fc.record({ command: name })), { maxKeys: 3, noNullPrototype: true });
  const shared = fc.dictionary(serverName, fc.oneof(fc.record({ url: fc.constantFrom("https://a.invalid", "https://b.invalid") }), fc.record({ command: name })), { maxKeys: 3, noNullPrototype: true }) as fc.Arbitrary<SharedMcpServers>;
  let run = 0;
  await fc.assert(
    fc.property(own, table, fc.array(shared, { minLength: 1, maxLength: 3 }), (mine, settings, rounds) => {
      const file = writeJson(join(dir, `${run}.json`), { settings, mcpServers: mine });
      const managed = join(dir, `${run++}-managed.json`);
      for (const round of rounds) {
        syncAgyMcp(round, file, managed);
        const now = readJson(file) as { settings: unknown; mcpServers: Record<string, object> };
        assert.deepEqual(now.settings, settings);
        assert.deepEqual(Object.keys(now.mcpServers).sort(), Object.keys({ ...mine, ...round }).sort());
        for (const [id, entry] of Object.entries(plain(mine))) {
          // Set aside only for a shared server at the same URL.
          const same = "serverUrl" in entry && round[id]?.url === entry.serverUrl;
          if (!same) assert.deepEqual(now.mcpServers[id], entry);
        }
      }
      syncAgyMcp({}, file, managed);
      assert.deepEqual(readJson(file), { settings, mcpServers: plain(mine) });
    }),
    { examples: [[{ a: { serverUrl: "https://b.invalid" } }, {}, [{ a: { url: "https://b.invalid" } }]]] },
  );
});

test("sharing a config dir never writes to it or over the profile's own files, even without symlinks", async () => {
  const refuse = (() => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  }) as unknown as typeof symlinkSync;
  const path = fc.constantFrom("CLAUDE.md", "keybindings.json", "settings.json", "rules/a.md", "rules/b.md", "agents/a.md", "commands/a.md", "skills/synced/x", "other.txt");
  // Skills are folders, which Windows can always link, so refusing those would only test the warning.
  const files: fc.Arbitrary<Record<string, string>> = fc.dictionary(path, text, { maxKeys: 6, noNullPrototype: true });
  await fc.assert(
    fc.property(files, files, fc.array(files, { maxLength: 2 }), fc.boolean(), (user, own, edits, symlinks) => {
      const home = tempDir();
      const [source, profile] = [join(home, "my config"), join(home, "profile")];
      mkdirSync(source);
      mkdirSync(profile);
      for (const [file, body] of Object.entries(user)) put(join(source, file), body);
      for (const [file, body] of Object.entries(own)) put(join(profile, file), body);
      for (const edit of [{}, ...edits]) {
        // The user edits their config between launches.
        for (const [file, body] of Object.entries(edit)) put(join(source, file), body);
        const before = snapshot(source);
        shareUserConfig("claude", home, source, profile, ...(symlinks ? [] : [refuse]));
        assert.deepEqual(snapshot(source), before);
        for (const [file, body] of Object.entries(own)) {
          const now = readFileSync(join(profile, file), "utf8");
          if (file === "CLAUDE.md") assert.ok(now.startsWith(Buffer.from(body).toString()));
          else assert.equal(now, body);
        }
        if (existsSync(join(source, "CLAUDE.md"))) {
          const imports = readFileSync(join(profile, "CLAUDE.md"), "utf8").split(/\r?\n/).filter((l) => l.trim() === "@~/my\\ config/CLAUDE.md");
          assert.equal(imports.length, 1);
        }
        for (const file of ["rules/a.md", "rules/b.md", "agents/a.md", "keybindings.json"]) {
          if (own[file] === undefined && existsSync(join(source, file))) {
            assert.equal(readFileSync(join(profile, file), "utf8"), readFileSync(join(source, file), "utf8"));
          }
        }
      }
      rmSync(home, { recursive: true });
    }),
    { numRuns: 60, examples: [[{ "agents/a.md": "" }, { "agents/a.md": "\0" }, [], false], [{}, {}, [{ "CLAUDE.md": "" }], false]] },
  );
});

test("launching any harness, any number of times, leaves the user's own files as they were", async (t) => {
  // It warns of each settings.json it cannot read, and many here are nonsense.
  t.mock.method(process.stderr, "write", () => true);
  const settings = fc.oneof(text, fc.jsonValue({ maxDepth: 2 }).map((v) => JSON.stringify(v)));
  const home = fc.record(
    {
      ".claude/CLAUDE.md": text,
      ".claude/settings.json": settings,
      ".claude/keybindings.json": settings,
      ".claude/rules/a.md": text,
      ".claude/skills/a/SKILL.md": text,
      ".claude.json": settings,
      ".grok/AGENTS.md": text,
      ".grok/config.toml": text,
      ".grok/skills/a/SKILL.md": text,
      ".codex/AGENTS.md": text,
      ".codex/config.toml": text,
      ".codex/hooks.json": settings,
      ".codex/skills/a/SKILL.md": text,
      ".config/opencode/opencode.json": settings,
      ".gemini/antigravity-cli/settings.json": settings,
      ".gitconfig": text,
    },
    { requiredKeys: [], noNullPrototype: true },
  );
  /** All but agy's config, checked below, and the data directory where our runner goes. */
  const theirs = (user: string) =>
    Object.fromEntries(Object.entries(snapshot(user)).filter(([path]) => /^\.(claude|grok|codex|config|gitconfig|gemini.antigravity-cli)/.test(path)));
  // agy reads hooks and servers only from the user's own files, so ours are merged into those.
  const objects = fc.dictionary(name, fc.jsonValue({ maxDepth: 1 }), { maxKeys: 3, noNullPrototype: true });
  const gemini = fc.record({ hooks: objects, settings: objects, mcpServers: fc.dictionary(serverName, fc.record({ command: name }), { maxKeys: 2, noNullPrototype: true }) });
  await fc.assert(
    fc.property(home, gemini, servers, fc.array(fc.constantFrom(...HARNESS_IDS), { minLength: 1, maxLength: 4 }), (files, agy, shared, launches) => {
      const s = sandbox();
      const user = join(s.tmp, "user");
      for (const [file, body] of Object.entries(files)) put(join(user, file), body!);
      const before = theirs(user);
      const hooksFile = writeJson(join(user, ".gemini", "config", "hooks.json"), agy.hooks);
      const mcpFile = writeJson(join(user, ".gemini", "config", "mcp_config.json"), { ...agy.settings, mcpServers: agy.mcpServers });
      saveSharedMcp(s.paths, shared);
      const accounts = new Map(launches.map((cli) => [cli, s.account(`${cli}:a`)]));
      for (const cli of launches) {
        const account = accounts.get(cli)!;
        prepareSessionLaunchConfig({
          account,
          modelSpec: account.models.medium!,
          lease: s.lease(account.id),
          handoffFilePath: join(s.tmp, "h.md"),
          userArgv: [],
          paths: s.paths,
          baseEnv: { HOME: user, ...s.dirs },
        });
      }
      assert.deepEqual(theirs(user), before);

      const hooks = readJson(hooksFile);
      for (const ours of OUR_AGY_HOOK_SETS) delete hooks[ours];
      assert.deepEqual(hooks, plain(agy.hooks));
      const { mcpServers, ...rest } = readJson(mcpFile) as { mcpServers: Record<string, unknown> };
      assert.deepEqual(rest, plain(agy.settings));
      for (const [id, entry] of Object.entries(plain(agy.mcpServers))) assert.deepEqual(mcpServers[id], entry);
      rmSync(s.tmp, { recursive: true });
    }),
    {
      numRuns: 40,
      examples: [
        [{ ".claude/skills/a/SKILL.md": "" }, { hooks: {}, settings: {}, mcpServers: {} }, {}, ["claude"]],
        [{}, { hooks: { a: {} }, settings: {}, mcpServers: {} }, {}, ["agy", "claude"]],
      ],
    },
  );
});

test("an opencode.json with anything of the user's in it is left alone", async () => {
  const s = sandbox();
  const account = s.account("opencode:a");
  const file = join(account.profile_dir!, "opencode.json");
  const config = fc
    .tuple(fc.dictionary(name, fc.jsonValue({ maxDepth: 1 }), { minKeys: 1, maxKeys: 3, noNullPrototype: true }), fc.option(name))
    .map(([own, model]): Record<string, unknown> => ({ ...own, ...(model ? { model } : {}) }))
    .filter((c) => !("provider" in c));
  await fc.assert(
    fc.property(config, (mine) => {
      const before = readFileSync(writeJson(file, mine), "utf8");
      ensureOpenCodeProviderConfig(file, account, account.models.medium!);
      assert.equal(readFileSync(file, "utf8"), before);
    }),
    { examples: [[{ a: [], model: "a" }]] },
  );
});

test("a hooks.json we cannot parse is not replaced", () => {
  const { paths, tmp } = sandbox();
  const env = { HOME: tmp };
  const file = join(tmp, ".gemini", "config", "hooks.json");
  put(file, '{ "a": {}, }');
  assert.throws(() => ensureAgyProfileIntegration(env, HARNESS_FOOTPRINT.agy.user(paths, env)), /is not valid JSON/);
  assert.match(readFileSync(file, "utf8"), /"a"/);
});

test("an opencode.json that only names the user's model is left alone", () => {
  const s = sandbox();
  const account = s.account("opencode:a");
  const file = writeJson(join(account.profile_dir!, "opencode.json"), { model: "a" });
  ensureOpenCodeProviderConfig(file, account, account.models.medium!);
  assert.deepEqual(readJson(file), { model: "a" });
});

test("a server the user defined with a quoted key is not defined twice in grok's config", () => {
  const home = tempDir();
  const file = join(home, "config.toml");
  writeFileSync(file, '[mcp_servers."a"]\nurl = "https://mine.invalid"\n');
  syncGrokMcp({ a: { url: "https://shared.invalid" } }, home);
  assert.doesNotThrow(() => parse(readFileSync(file, "utf8")));
});

test("a grok config that does not parse keeps what the user wrote", () => {
  const home = tempDir();
  const file = join(home, "config.toml");
  writeFileSync(file, "[ui\n");
  syncGrokMcp({ a: { url: "https://shared.invalid" } }, home);
  assert.match(readFileSync(file, "utf8"), /^\[ui\n[^]*\[mcp_servers\.a\]/);
});
