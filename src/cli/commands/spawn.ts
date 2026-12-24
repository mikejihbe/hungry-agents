import { FsStateStore } from "../../state/fs-store.js";
import { parseArgs } from "node:util";
import { loadConfig } from "../../config/schema.js";
import { HungryPaths } from "../../paths.js";
import { runSpawn } from "../../orchestration/spawn.js";
import { parseCliFlag, parseTierFlag } from "../flags.js";
import { SPAWN_HELP, argvWantsHelp } from "../subcommand-help.js";

export async function runSpawnCommand(
  paths: HungryPaths,
  rawArgv: string[],
): Promise<void> {
  const dashDashIdx = rawArgv.indexOf("--");
  const ownArgs =
    dashDashIdx === -1 ? rawArgv.slice(1) : rawArgv.slice(1, dashDashIdx);
  if (argvWantsHelp(ownArgs)) {
    process.stdout.write(SPAWN_HELP);
    return;
  }
  const passthrough =
    dashDashIdx === -1 ? [] : rawArgv.slice(dashDashIdx + 1);

  const { values } = parseArgs({
    args: ownArgs,
    options: {
      tier: { type: "string" },
      cli: { type: "string" },
      prompt: { type: "string" },
      "spec-file": { type: "string" },
      "parent-lease": { type: "string" },
      "terminal-backend": { type: "string" },
      detach: { type: "boolean", default: false },
      interactive: { type: "boolean" },
      headless: { type: "boolean" },
      "no-focus": { type: "boolean", default: false },
      label: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const config = loadConfig(paths);
  const res = await runSpawn(
    {
      tier: parseTierFlag(values.tier, config.defaults.default_tier),
      cli: parseCliFlag(values.cli),
      prompt: typeof values.prompt === "string" ? values.prompt : undefined,
      specFile:
        typeof values["spec-file"] === "string"
          ? values["spec-file"]
          : undefined,
      parent_lease_id:
        typeof values["parent-lease"] === "string"
          ? new FsStateStore(paths).expandLeaseId(values["parent-lease"].trim())
          : undefined,
      terminal_backend:
        typeof values["terminal-backend"] === "string"
          ? values["terminal-backend"]
          : undefined,
      detach: values.detach === true,
      interactive:
        typeof values.interactive === "boolean"
          ? values.interactive
          : undefined,
      headless:
        typeof values.headless === "boolean" ? values.headless : undefined,
      focus: values["no-focus"] === true ? false : undefined,
      label: typeof values.label === "string" ? values.label : undefined,
      extraArgs: passthrough,
    },
    paths,
  );
  if (values.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  } else if (res.next_step) {
    // Without this a parent that omits --json never learns how to be woken.
    process.stdout.write(`[hungry-agents] ${res.next_step}\n`);
  }
  if (!res.ok) process.exitCode = 1;
}