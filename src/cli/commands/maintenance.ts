import { writeEmptyConfigIfMissing } from "../../config/schema.js";
import type { HungryPaths } from "../../paths.js";
import { runLiveSmokeMatrix } from "../../smoke/live-matrix.js";
import { runSmoke } from "../../smoke/runner.js";
import { printSmokeReport } from "../../smoke/report.js";
import { FsStateStore } from "../../state/fs-store.js";
import { CAPABILITY_TIERS, HARNESS_IDS, type HarnessId } from "../../types.js";
import {
  type Command,
  command,
  flag,
  type Invocation,
  JSON_FLAG,
  option,
  type OptionValues,
  parseChoice,
  ROUTING_OPTIONS,
  say,
  sayJson,
} from "../command.js";
import { runDoctor } from "../../smoke/doctor.js";
import { runInstall, runUninstall } from "../installer.js";

const SMOKE_OPTIONS = {
  harness: option("<a,b>", "Only these harnesses"),
  backend: option("<ids>|all", "Only these terminal backends"),
  live: flag("Use real CLIs"),
  "live-spawn": flag("Start real child sessions (uses quota)"),
  matrix: flag("Every harness on every backend, checking each child (uses quota)"),
  "validate-spawn": flag("With --live-spawn, wait for each child to report"),
  "keep-failed": flag("Leave the children of a failed check open (they are otherwise closed)"),
  "skip-preamble": flag("With --matrix, skip the checks before spawning"),
  "spawn-timeout-ms": option("<n>", "How long to wait for a child"),
  "spawn-poll-ms": option("<n>"),
  "matrix-output": option("<path>", "Also write the JSON report here"),
  "no-child-quota-probe": flag("Do not probe each child's account"),
  "parent-lease": option("<id>", "Default: env HUNGRY_AGENTS_LEASE_ID"),
  tier: ROUTING_OPTIONS.tier,
  strict: flag("Fail on warnings"),
  ...JSON_FLAG,
};

const splitList = (raw: string): string[] => raw.split(",").map((s) => s.trim()).filter(Boolean);
const parseHarnesses = (raw: string, name: string): HarnessId[] =>
  splitList(raw).map((cli) => parseChoice(cli, HARNESS_IDS, name));

async function smoke(paths: HungryPaths, values: OptionValues<typeof SMOKE_OPTIONS>): Promise<void> {
  const milliseconds = (raw: string | undefined) => Number(raw) || undefined;
  const options = {
    harnesses: values.harness ? parseHarnesses(values.harness, "--harness") : [...HARNESS_IDS],
    backends:
      values.backend === "all"
        ? ["hooks_only", "rex", "internal"]
        : values.backend
          ? splitList(values.backend)
          : undefined,
    parentLeaseId: values["parent-lease"],
    tier: values.tier ? parseChoice(values.tier, CAPABILITY_TIERS, "--tier") : undefined,
    strict: values.strict,
    spawnTimeoutMs: milliseconds(values["spawn-timeout-ms"] ?? process.env["HUNGRY_AGENTS_SPAWN_TIMEOUT_MS"]),
    spawnPollMs: milliseconds(values["spawn-poll-ms"]),
    matrixOutput: values["matrix-output"],
    childQuotaProbe: !values["no-child-quota-probe"],
    keepFailed: values["keep-failed"],
  };
  const report = values.matrix
    ? await runLiveSmokeMatrix(paths, { ...options, preamble: !values["skip-preamble"] })
    : await runSmoke(paths, {
        ...options,
        live: values.live || values["live-spawn"],
        liveSpawn: values["live-spawn"],
        validateSpawn: values["validate-spawn"],
      });
  if (values.json) sayJson(report);
  else printSmokeReport(report);
  if (!report.ok) process.exitCode = 1;
}

export const MAINTENANCE_COMMANDS: Record<string, Command> = {
  init: command({
    summary: "Write an empty config file",
    usage: ["init [--force]"],
    options: { force: flag("Overwrite an existing config") },
    examples: ["init"],
    run({ paths, values }) {
      const { created, path } = writeEmptyConfigIfMissing(paths, values.force);
      new FsStateStore(paths);
      say(
        created
          ? `Initialized config at ${path} (add accounts with: hungry-agents login <cli> [name])`
          : `Config already exists at ${path}`,
      );
    },
  }),

  install: command({
    summary: "Set up hooks, the skill and the optional poller",
    usage: ["install [--daemon] [--json]"],
    options: {
      daemon: flag("Also install the background quota poller"),
      ...JSON_FLAG,
    },
    examples: ["install", "install --daemon"],
    run({ paths, values }) {
      const manifest = runInstall(paths, { installDaemon: values.daemon });
      if (values.json) return sayJson(manifest);
      if (manifest.removed.length) {
        say(`Removed the PATH shims of an older version:\n${manifest.removed.map((item) => `  - ${item}`).join("\n")}
"claude" and the other CLIs now run on their own. Use "hungry-agents open" for a managed session,
and open a new terminal if this one can't find a CLI.\n`);
      }
      say(`Installed hungry-agents:
  Config:      ${paths.configFile}
  State dir:   ${paths.stateDir}
  Skill link:  ${manifest.skill_symlink ?? "(already present or skipped)"}

Register accounts directly from the CLI:
  hungry-agents login claude work --no-overage
  hungry-agents login grok personal
  hungry-agents login agy
  hungry-agents login opencode studio --url http://mac-studio.local:11435
  hungry-agents login cursor work

Then start a session:
  hungry-agents open`);
    },
  }),

  uninstall: command({
    summary: "Remove everything hungry-agents added",
    usage: ["uninstall [--purge | --purge-state --purge-profiles] [--dry-run] [--json]"],
    options: {
      purge: flag("Also delete state, sign-ins, config and the shared MCP list"),
      "purge-state": flag("Also delete leases, quota readings and handoffs"),
      "purge-profiles": flag("Also delete every account's sign-in"),
      "dry-run": flag("List what would be removed; change nothing"),
      ...JSON_FLAG,
    },
    examples: ["uninstall --dry-run", "uninstall --purge --dry-run"],
    run({ paths, values }) {
      const dryRun = values["dry-run"];
      const { removed, preserved } = runUninstall(paths, {
        purgeState: values.purge || values["purge-state"],
        purgeProfiles: values.purge || values["purge-profiles"],
        purgeConfig: values.purge,
        dryRun,
      });
      if (values.json) return sayJson({ removed, preserved });
      const list = (title: string, items: string[]) => {
        if (items.length) say(`${title}:\n${items.map((item) => `  - ${item}`).join("\n")}`);
      };
      say(dryRun ? "Dry run: nothing was changed." : "Uninstalled hungry-agents.");
      list(dryRun ? "Would remove" : "Removed", removed);
      list(`${dryRun ? "Would preserve" : "Preserved"} (use --purge to delete)`, preserved);
      say("To remove the command itself: npm uninstall -g hungry-agents");
    },
  }),

  doctor: command({
    summary: "Health checks",
    usage: ["doctor [--json] [--smoke [smoke options]]"],
    options: { smoke: flag("Run the smoke suite instead; takes its options"), ...SMOKE_OPTIONS },
    examples: ["doctor", "doctor --smoke --harness grok"],
    async run({ paths, values }) {
      if (values.smoke) return smoke(paths, values);
      const res = runDoctor(paths);
      if (values.json) sayJson(res);
      else for (const c of res.checks) say(`[${c.status.toUpperCase()}] ${c.name.padEnd(22)} ${c.detail}`);
      if (!res.ok) process.exitCode = 1;
    },
  }),

  smoke: command({
    summary: "Check every harness and terminal backend (offline by default)",
    usage: ["smoke [options]"],
    options: SMOKE_OPTIONS,
    examples: ["smoke", "smoke --harness claude --live"],
    run: ({ paths, values }: Invocation<typeof SMOKE_OPTIONS>) => smoke(paths, values),
  }),
};
