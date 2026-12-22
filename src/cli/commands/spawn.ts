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
          ? values["parent-lease"]
          : undefined,
      terminal_backend:
        typeof values["terminal-backend"] === "string"
          ? values["terminal-backend"]
          : undefined,
      detach: values.detach === true,
      extraArgs: passthrough,
    },
    paths,
  );
  if (values.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  }
  if (!res.ok) process.exitCode = 1;
}