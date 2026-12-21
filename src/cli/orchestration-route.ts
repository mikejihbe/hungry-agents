import { HungryPaths } from "../paths.js";
import { runAgentsCommand } from "./commands/agents.js";
import { runDispatchOrchestrationCommand } from "./commands/dispatch-cmd.js";
import { runSpawnCommand } from "./commands/spawn.js";

export async function tryOrchestrationCli(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
  if (subcmd === "agents") {
    await runAgentsCommand(paths, rawArgv.slice(1));
    return true;
  }
  if (subcmd === "spawn") {
    await runSpawnCommand(paths, rawArgv);
    return true;
  }
  if (subcmd === "dispatch") {
    await runDispatchOrchestrationCommand(paths, rawArgv);
    return true;
  }
  return false;
}