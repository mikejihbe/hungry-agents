import { HungryPaths } from "../paths.js";
import { tryLifecycleCommands } from "./commands/lifecycle.js";
import { tryLoginCommand } from "./commands/login.js";
import { tryConfigCommands } from "./commands/config.js";
import { tryAccountCommands } from "./commands/account.js";
import { tryTelemetryCommands } from "./commands/telemetry.js";
import { tryProjectCommands } from "./commands/project.js";
import { tryWhichCommand } from "./commands/which.js";
import { tryOpenCommand } from "./commands/open.js";
import { tryMcpCommand } from "./commands/mcp.js";
import { tryHandoffCommand } from "./commands/handoff.js";
import { tryMaintCommands } from "./commands/maint.js";
import { tryResumeSessionCommand } from "./commands/resume-session.js";

export async function tryCoreCli(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
  if (await tryLifecycleCommands(subcmd, paths, rawArgv)) return true;
  if (await tryLoginCommand(subcmd, paths, rawArgv)) return true;
  if (await tryConfigCommands(subcmd, paths, rawArgv)) return true;
  if (await tryAccountCommands(subcmd, paths, rawArgv)) return true;
  if (await tryTelemetryCommands(subcmd, paths, rawArgv)) return true;
  if (await tryProjectCommands(subcmd, paths, rawArgv)) return true;
  if (await tryWhichCommand(subcmd, paths, rawArgv)) return true;
  if (await tryOpenCommand(subcmd, paths, rawArgv)) return true;
  if (await tryMaintCommands(subcmd, paths, rawArgv)) return true;
  if (await tryMcpCommand(subcmd, paths, rawArgv)) return true;
  if (await tryHandoffCommand(subcmd, paths, rawArgv)) return true;
  if (await tryResumeSessionCommand(subcmd, paths, rawArgv)) return true;
  return false;
}