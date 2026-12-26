import { resolveHungryPaths } from "../paths.js";
import { maybeRefreshPricingCatalog } from "../pricing/refresh.js";
import { tryCoreCli } from "./core-commands.js";
import { HELP_TEXT } from "./help.js";
import { tryOrchestrationCli } from "./orchestration-route.js";
import { withHelpPointer } from "./errors.js";
import { helpRequest, renderHelpPage } from "./help-pages.js";

async function runCli(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const subcmd = rawArgv[0];

  const page = helpRequest(rawArgv);
  if (page) {
    process.stdout.write(renderHelpPage(page));
    return;
  }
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
  process.stderr.write(`Error: ${withHelpPointer(err, process.argv.slice(2))}\n`);
  process.exit(1);
});
