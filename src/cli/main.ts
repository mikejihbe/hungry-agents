import { resolveHungryPaths } from "../paths.js";
import { maybeRefreshPricingCatalog } from "../pricing/refresh.js";
import { helpRequest, renderHelpPage, renderOverview, runCommand, withHelpPointer } from "./help.js";

async function main(argv: string[]): Promise<void> {
  const page = helpRequest(argv);
  if (page) {
    process.stdout.write(renderHelpPage(page));
  } else if (!argv[0] || ["-h", "--help", "help"].includes(argv[0])) {
    process.stdout.write(renderOverview());
  } else {
    const paths = resolveHungryPaths();
    await maybeRefreshPricingCatalog(paths);
    await runCommand(paths, argv);
  }
}

const argv = process.argv.slice(2);
main(argv).catch((err) => {
  process.stderr.write(`Error: ${withHelpPointer(err, argv)}\n`);
  process.exit(1);
});
