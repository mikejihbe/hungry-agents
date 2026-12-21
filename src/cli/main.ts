import { resolveHungryPaths } from "../paths.js";
import { maybeRefreshPricingCatalog } from "../pricing/refresh.js";
import { tryCoreCli } from "./core-commands.js";
import { HELP_TEXT } from "./help.js";
import { tryOrchestrationCli } from "./orchestration-route.js";

async function runCli(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const subcmd = rawArgv[0];

  if (!subcmd || subcmd === "-h" || subcmd === "--help" || subcmd === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const paths = resolveHungryPaths();
  await maybeRefreshPricingCatalog(paths);

  if (await tryCoreCli(subcmd, paths, rawArgv)) {
    return;
  }
  if (await tryOrchestrationCli(subcmd, paths, rawArgv)) {
    return;
  }

  throw new Error(`Unknown command "${subcmd}". Run "hungry-agents --help".`);
}

runCli().catch((err) => {
  process.stderr.write(
    `Error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
