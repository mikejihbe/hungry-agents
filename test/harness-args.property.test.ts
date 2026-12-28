/** Properties of the arguments we build for each harness, and of how we read a caller's back. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import * as fc from "fast-check";
import { helpRequest } from "../src/cli/help.js";
import { buildHeadlessArgs, buildInteractiveArgs } from "../src/harness/argv.js";
import { prepareSessionLaunchConfig } from "../src/launch/profile-setup.js";
import { parseMcpAdd } from "../src/mcp/add-args.js";
import { droppedFlags, readSessionTask, rotatedArgs } from "../src/session/rotation.js";
import { HARNESS_IDS } from "../src/types.js";
import { sandbox } from "./helpers.js";

const cli = fc.constantFrom(...HARNESS_IDS);
/** Codex has its own flags and its own way to reopen a conversation, so it has a property of its own. */
const notCodex = fc.constantFrom(...HARNESS_IDS.filter((id) => id !== "codex"));
/** Text that is not a flag: a prompt, or a flag's value. `e` is short for `exec` on codex. */
const words = fc.string({ unit: "grapheme", minLength: 1, maxLength: 12 }).filter((t) => t.trim() !== "" && !t.startsWith("-") && t !== "e");
/** One flag as the caller typed it, with its value if it takes one. */
const twoWords = fc.tuple(fc.constantFrom("--disallowedTools", "--add-dir", "--max-turns"), words);
const valued = fc.oneof(twoWords, words.map((value) => [`--append-system-prompt=${value}`]));
const flags = fc.array(fc.oneof(valued, fc.constantFrom(["--verbose"], ["--debug"])), { maxLength: 4 });
const model = fc.oneof(
  fc.tuple(fc.constantFrom("--model", "-m", "--effort"), words),
  words.map((value) => [`--model=${value}`]),
);
const resume = fc.oneof(
  fc.tuple(fc.constantFrom("-r", "--resume", "--conversation", "--session"), words),
  words.map((id) => [`--resume=${id}`]),
  fc.constantFrom(["-c"], ["--continue"]),
);

test("the prompt we launch with is the one replaced when the session moves", async () => {
  await fc.assert(
    fc.property(cli, words, words, flags, fc.array(twoWords, { minLength: 1, maxLength: 3 }), (id, prompt, next, extra, headlessExtra) => {
      for (const [args, headless] of [
        [buildInteractiveArgs(id, prompt, id === "codex" ? [] : extra.flat()), false],
        [buildHeadlessArgs(id, prompt), true],
        // The caller's flags replace ours, so without a `-p` among them this is not headless.
        // Flags that end just before the prompt are the todos below, and so are those after codex's.
        [buildHeadlessArgs(id, prompt, id === "agy" ? ["-p"] : headlessExtra.flat()), id === "agy"],
      ] as const) {
        const task = readSessionTask(id, args);
        assert.equal(task.headless, headless);
        assert.equal(task.args[task.promptAt], prompt);
        assert.deepEqual(rotatedArgs(task, id, next), task.args.with(task.promptAt, next));
      }
    }),
    { examples: [["agy", "!", "!", [], [["--disallowedTools", "!"]]]] },
  );
});

test("a move drops the flags that reopen a conversation, and only those", async () => {
  const pieces = fc.array(fc.oneof(valued.map((args) => ({ args, reopens: false })), resume.map((args) => ({ args, reopens: true }))), { maxLength: 6 });
  await fc.assert(
    fc.property(notCodex, words, pieces, (id, prompt, given) => {
      const kept = given.filter((p) => !p.reopens).flatMap((p) => p.args);
      const task = readSessionTask(id, buildInteractiveArgs(id, prompt, given.flatMap((p) => p.args)));
      assert.deepEqual(task.args, buildInteractiveArgs(id, prompt, kept));
      assert.deepEqual(readSessionTask(id, task.args), task);
    }),
    { examples: [["claude", "!", [{ args: ["--continue"], reopens: true }]]] },
  );
});

test("another harness gets the prompt alone, and is told every flag left behind but the model", async () => {
  const pieces = fc.array(fc.oneof(valued.map((args) => ({ args, isModel: false })), model.map((args) => ({ args, isModel: true }))), { maxLength: 5 });
  await fc.assert(
    fc.property(notCodex, cli, words, words, pieces, (from, to, prompt, next, given) => {
      fc.pre(from !== to);
      const task = readSessionTask(from, buildInteractiveArgs(from, prompt, given.flatMap((p) => p.args)));
      assert.deepEqual(rotatedArgs(task, to, next), buildInteractiveArgs(to, next));
      assert.deepEqual(droppedFlags(task, to), given.filter((p) => !p.isModel).flatMap((p) => p.args));
      assert.deepEqual(droppedFlags(task, from), []);
    }),
    { examples: [["claude", "agy", "!", "!", [{ args: ["--model", "!"], isModel: true }]]] },
  );
});

test("codex drops the conversation it reopened, and tells another harness every flag left behind but the model", async () => {
  const reopened = fc.oneof(fc.constant([]), fc.constant(["resume", "--last"]), fc.tuple(fc.constantFrom("resume", "fork"), words));
  const flag = fc.oneof(fc.tuple(fc.constantFrom("--sandbox", "--add-dir", "-c"), words), fc.constantFrom(["--search"], ["--oss"]));
  const ownModel = fc.oneof(fc.constant([]), fc.tuple(fc.constantFrom("--model", "-m", "--effort"), words));
  await fc.assert(
    fc.property(notCodex, fc.boolean(), reopened, fc.array(flag, { maxLength: 4 }), ownModel, words, words, (to, headless, reopen, given, model, prompt, next) => {
      const exec = headless ? ["exec"] : [];
      const kept = [...exec, ...given.flat(), ...model, prompt];
      const task = readSessionTask("codex", [...exec, ...reopen, ...given.flat(), ...model, prompt]);
      assert.deepEqual(task, { cli: "codex", args: kept, headless, promptAt: kept.length - 1 });
      assert.deepEqual(rotatedArgs(task, "codex", next), kept.with(-1, next));
      assert.deepEqual(rotatedArgs(task, to, next), (headless ? buildHeadlessArgs : buildInteractiveArgs)(to, next));
      assert.deepEqual(droppedFlags(task, to), given.flat());
    }),
    { examples: [["claude", true, ["resume", "--last"], [["--search"]], ["-m", "!"], "!", "!"]] },
  );
});

test("a launch passes the caller's arguments on in order, and never overrides their model or permissions", async () => {
  const s = sandbox();
  const accounts = new Map(HARNESS_IDS.map((id) => [id, s.account(`${id}:a`)]));
  const lease = s.lease();
  const permission = fc.constantFrom(["--permission-mode", "plan"], ["--permission-mode=plan"], ["--yolo"], ["--auto-review"]);
  await fc.assert(
    fc.property(
      cli,
      words,
      fc.boolean(),
      flags,
      fc.option(fc.oneof(fc.tuple(fc.constant("--model"), words), words.map((m) => [`--model=${m}`])), { nil: [] }),
      fc.option(permission, { nil: [] }),
      (id, prompt, headless, extra, ownModel, ownPermission) => {
        const own = [...ownModel, ...ownPermission, ...extra.flat()];
        const [first, ...rest] = headless ? buildHeadlessArgs(id, prompt) : buildInteractiveArgs(id, prompt);
        const userArgv = [first!, ...rest, ...own];
        const { finalArgv } = prepareSessionLaunchConfig({
          account: accounts.get(id)!,
          modelSpec: { role: "primary", optimistic_turn_cost: 0, model: "the-tiers-model" },
          lease,
          handoffFilePath: join(s.tmp, "h.md"),
          userArgv,
          paths: s.paths,
          baseEnv: { HOME: s.tmp },
        });
        if (id === "opencode" && headless) {
          // `run` only counts as a subcommand when it is first; our flags go right after it.
          assert.equal(finalArgv[0], "run");
          assert.deepEqual(finalArgv.slice(-userArgv.length + 1), userArgv.slice(1));
        } else {
          assert.deepEqual(finalArgv.slice(-userArgv.length), userArgv);
        }
        const takesModel = id !== "opencode" || headless;
        assert.equal(finalArgv.includes("the-tiers-model"), takesModel && ownModel.length === 0);
        const ours = finalArgv.slice(0, finalArgv.length - userArgv.length + (finalArgv[0] === "run" ? 1 : 0));
        const bypasses = ours.filter((a) => ["--dangerously-skip-permissions", "--always-approve", "--auto", "--force", "--dangerously-bypass-approvals-and-sandbox"].includes(a));
        const root = id === "claude" && process.getuid?.() === 0;
        assert.equal(bypasses.length, ownPermission.length > 0 || root ? 0 : 1);
      },
    ),
    {
      examples: [
        ["claude", "!", false, [], [], []],
        ["claude", "!", false, [], ["--model", "!"], []],
        ["claude", "!", false, [], [], ["--permission-mode", "plan"]],
      ],
    },
  );
});

test("nothing after `--` is taken as our own help flag", async () => {
  const anyArg = fc.oneof(words, fc.constantFrom("-h", "--help", "help", "--"));
  await fc.assert(
    fc.property(fc.array(anyArg, { maxLength: 5 }), (theirs) => {
      assert.equal(helpRequest(["open", "--", ...theirs]), null);
      assert.equal(helpRequest(["open", "--help", "--", ...theirs]), "open");
    }),
    { examples: [[["-h"]]] },
  );
});

test("a server added with a harness's own `mcp add` syntax is read back whole", async () => {
  const name = fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/).filter((n) => !n.startsWith("-") && n !== "hungry-agents");
  const key = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,6}$/);
  const value = fc.oneof(
    fc.string({ unit: "grapheme", maxLength: 10 }),
    fc.string({ unit: fc.constantFrom("a", "=", ":", "-", " "), maxLength: 6 }),
  );
  const table = (values: fc.Arbitrary<string>) => fc.dictionary(key, values, { maxKeys: 3, noNullPrototype: true });
  const remote = fc.record({ url: fc.webUrl(), headers: table(value.map((v) => v.trim())) });
  const local = fc.record({ command: words.filter((c) => !/^https?:/.test(c)), args: fc.array(value, { maxLength: 4 }), env: table(value) });
  const some = <T extends object>(field: string, values: T) => (Object.keys(values).length ? { [field]: values } : {});
  await fc.assert(
    fc.property(name, fc.oneof(remote, local), fc.boolean(), (id, server, scoped) => {
      const scope = scoped ? ["--scope", "user"] : [];
      if ("url" in server) {
        const headers = Object.entries(server.headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]);
        const argv = ["--transport", "http", ...scope, id, server.url, ...headers];
        assert.deepEqual(parseMcpAdd(argv).server, { url: server.url, ...some("headers", server.headers) });
      } else {
        const env = Object.entries(server.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
        const parsed = parseMcpAdd([id, ...scope, ...env, "--", server.command, ...server.args]);
        const args = server.args.length ? { args: server.args } : {};
        assert.deepEqual(parsed, {
          name: id, force: false, dryRun: false, server: { command: server.command, ...args, ...some("env", server.env) },
        });
      }
    }),
    { examples: [["a", { url: "http://a.aa", headers: { A: ":" } }, false]] },
  );
});

test("a flag after claude's bare `-p` is not taken for the prompt", { todo: "readSessionTask assumes `-p` takes a value on every harness" }, () => {
  const task = readSessionTask("claude", buildHeadlessArgs("claude", "a", ["-p", "--verbose"]));
  assert.equal(task.args[task.promptAt], "a");
});

test("a prompt after `--flag=value` is still the prompt", { todo: "readSessionTask takes it for the flag's value" }, () => {
  const task = readSessionTask("claude", buildHeadlessArgs("claude", "a", ["--append-system-prompt=b"]));
  assert.equal(task.args[task.promptAt], "a");
});

test("a prompt after a flag that takes no value is still the prompt", { todo: "readSessionTask cannot tell `--verbose a` from `--model a`" }, () => {
  const task = readSessionTask("claude", buildHeadlessArgs("claude", "a", ["--verbose"]));
  assert.equal(task.args[task.promptAt], "a");
});

test("opencode's `-s <session>` is dropped like `--session`", { todo: "`-s` is missing from RESUME_VALUE_FLAGS" }, () => {
  assert.deepEqual(readSessionTask("opencode", ["run", "-s", "ses_1", "a"]).args, ["run", "a"]);
});

test("a codex prompt with flags after it is still the prompt", { todo: "codexTask only looks at the last argument, though we put the prompt first" }, () => {
  const task = readSessionTask("codex", buildInteractiveArgs("codex", "a", ["--sandbox", "read-only"]));
  assert.equal(task.args[task.promptAt], "a");
});

test("codex's `-p <profile>` is told to the next harness whole", { todo: "droppedFlags takes `-p` for a prompt flag, and passes on the profile's name alone" }, () => {
  assert.deepEqual(droppedFlags(readSessionTask("codex", ["-p", "work", "a"]), "claude"), ["-p", "work"]);
});
