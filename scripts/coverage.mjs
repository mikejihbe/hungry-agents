/**
 * Runs `npm test` with coverage and holds src to two limits: the floor in
 * coverage-floor.json, and CHANGED_LINES of what this branch changes.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transform } from "esbuild";
import { CoverageReport } from "monocart-coverage-reports";

const BASE = "origin/main";
const CHANGED_LINES = 90;
const FLOOR_FILE = "coverage-floor.json";

function git(...args) {
  const { status, stdout } = spawnSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 28 });
  return status === 0 ? stdout : null;
}

function stop(message) {
  console.error(message);
  process.exit(1);
}

/** Where this branch left the base; asked for first, so that a missing base fails before the tests run. */
function forkPoint() {
  if (git("rev-parse", "--verify", `${BASE}^{commit}`) === null) {
    stop(`Coverage compares changed lines with ${BASE}, which this clone does not have. Run: git fetch origin main:refs/remotes/${BASE}`);
  }
  const commit = git("merge-base", BASE, "HEAD");
  return commit?.trim() ?? stop(`HEAD and ${BASE} share no commit here. In a shallow clone, run: git fetch --unshallow origin`);
}

/** Runs a command where its output shows, and says whether it succeeded. */
function run(command, env = {}) {
  return spawnSync(command, { shell: true, stdio: "inherit", env: { ...process.env, ...env } }).status === 0;
}

/** Maps what V8 counted, in the tests and every program they started, back to src. */
async function writeLcov(rawDir) {
  const report = new CoverageReport({
    outputDir: "coverage",
    baseDir: process.cwd(),
    reports: ["lcovonly"],
    logging: "error",
    entryFilter: ({ url }) => /\/dist(-test)?\/[^/]+\.mjs$/.test(url),
    sourceFilter: (path) => path.startsWith("src/"),
    // Files that no test loads count too, as not covered.
    all: {
      dir: "src",
      transformer: async (entry) => {
        const { code, map } = await transform(entry.source, { loader: "ts", sourcemap: true, sourcefile: entry.url });
        Object.assign(entry, { source: code, sourceMap: JSON.parse(map) });
      },
    },
  });
  await report.addFromDir(rawDir);
  await report.generate();
}

/** Hits per file and line, and totals. A line counts where a statement starts, so types and comments do not. */
function readLcov() {
  const files = new Map();
  const totals = { LF: 0, LH: 0, BRF: 0, BRH: 0 };
  let lines;
  for (const row of readFileSync("coverage/lcov.info", "utf8").split("\n")) {
    const [, key, value] = /^(\w+):(.*)$/.exec(row) ?? [];
    if (key === "SF") files.set(value, (lines = new Map()));
    else if (key === "DA") lines.set(...value.split(",").map(Number));
    else if (key in totals) totals[key] += Number(value);
  }
  return { files, lines: (100 * totals.LH) / totals.LF, branches: (100 * totals.BRH) / totals.BRF };
}

/** `[file, line]` for each line of src that is not in `base`, committed or not. */
function changedLines(base) {
  const changed = [];
  let file;
  const diff = git("diff", "-U0", "-M", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", base, "--", "src");
  for (const row of diff.split("\n")) {
    if (row.startsWith("+++ ")) file = row.slice("+++ b/".length);
    const [, start, count = 1] = /^@@ \S+ \+(\d+)(?:,(\d+))? @@/.exec(row) ?? [];
    for (let i = 0; start && i < count; i++) changed.push([file, Number(start) + i]);
  }
  for (const path of git("ls-files", "--others", "--exclude-standard", "--", "src").split("\n").filter(Boolean)) {
    readFileSync(path, "utf8").split("\n").forEach((_, i) => changed.push([path, i + 1]));
  }
  return changed;
}

function checkFloor(measured, base) {
  const floor = JSON.parse(readFileSync(FLOOR_FILE, "utf8"));
  const before = JSON.parse(git("show", `${base}:${FLOOR_FILE}`) ?? "{}");
  return Object.entries(floor).flatMap(([kind, least]) => {
    console.log(`${kind}: ${measured[kind].toFixed(2)}% of src, floor ${least}%`);
    return [
      // Measured on macOS: elsewhere the macOS-only paths never run.
      process.platform === "darwin" && measured[kind] < least && `${kind} fell below the floor. Test what you added, or restore the test you removed.`,
      least < before[kind] && `${FLOOR_FILE} lowers ${kind} from ${before[kind]}. The floor only goes up.`,
    ];
  });
}

function checkChanged(files, base) {
  const counted = changedLines(base).filter(([file, line]) => files.get(file)?.has(line));
  const missed = counted.filter(([file, line]) => files.get(file).get(line) === 0);
  const percent = counted.length ? 100 * (1 - missed.length / counted.length) : 100;
  console.log(`changed lines: ${percent.toFixed(2)}% of ${counted.length} since ${BASE}, at least ${CHANGED_LINES}%`);
  if (percent >= CHANGED_LINES) return [];
  return ["Too few of the changed lines are tested. No test runs:", ...missed.map(([file, line]) => `  ${file}:${line}`)];
}

const base = forkPoint();
const rawDir = mkdtempSync(join(tmpdir(), "ha-coverage-"));
try {
  if (!run("npm test", { NODE_V8_COVERAGE: rawDir })) process.exitCode = 1;
  else {
    await writeLcov(rawDir);
    const measured = readLcov();
    const problems = [...checkFloor(measured, base), ...checkChanged(measured.files, base)].filter(Boolean);
    if (problems.length) {
      console.error(problems.join("\n"));
      process.exitCode = 1;
    }
  }
} finally {
  // A program a test left running may still be writing its counts here.
  rmSync(rawDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  // `dist` goes back to what ships, after the report, which reads the files that ran.
  if (!run("npm run --silent build")) process.exitCode = 1;
}
