import { parseArgs } from "node:util";
import { loadConfig } from "../../config/schema.js";
import { HungryPaths } from "../../paths.js";
import { runDispatch } from "../dispatch.js";
import { parseCliFlag, parseTierFlag } from "../flags.js";
import { DISPATCH_HELP, argvWantsHelp } from "../subcommand-help.js";

export async function runDispatchOrchestrationCommand(
  paths: HungryPaths,
  rawArgv: string[],
): Promise<void> {
  const dashDashIdx = rawArgv.indexOf("--");
  const ownArgs =
    dashDashIdx === -1 ? rawArgv.slice(1) : rawArgv.slice(1, dashDashIdx);
  if (argvWantsHelp(ownArgs)) {
    process.stdout.write(DISPATCH_HELP);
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
      "resume-lease": { type: "string" },
      "max-rollovers": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const config = loadConfig(paths);
  const res = await runDispatch(
    {
      tier: parseTierFlag(values.tier, config.defaults.default_tier),
      cli: parseCliFlag(values.cli),
      prompt: typeof values.prompt === "string" ? values.prompt : undefined,
      specFile:
        typeof values["spec-file"] === "string"
          ? values["spec-file"]
          : undefined,
      resumeLeaseId:
        typeof values["resume-lease"] === "string"
          ? values["resume-lease"]
          : undefined,
      maxRollovers: values["max-rollovers"]
        ? Number(values["max-rollovers"])
        : undefined,
      extraArgs: passthrough,
    },
    paths,
  );
  if (values.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  }
  if (!res.ok) process.exitCode = 1;
}