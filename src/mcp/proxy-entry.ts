import { join } from "node:path";
import { resolveHungryPaths } from "../paths.js";
import { openBrowser, signIn } from "./oauth.js";
import { runProxy } from "./proxy.js";

const [verb, url] = process.argv.slice(2);
const authDir = process.env["HUNGRY_AGENTS_MCP_AUTH_DIR"] ?? join(resolveHungryPaths().stateDir, "mcp-auth");

if (verb === "serve" && url) {
  await runProxy(url, authDir, process.env["HUNGRY_AGENTS_MCP_LOG"]);
} else if (verb === "login" && url) {
  await signIn(url, authDir, (authorizeUrl) => {
    process.stdout.write(`Opening your browser. If it does not open, visit:\n${authorizeUrl}\n`);
    openBrowser(authorizeUrl);
  });
  process.stdout.write(`signed in: ${url}\n`);
  process.exit(0);
} else {
  process.stderr.write("usage: mcp-proxy <login|serve> <url>\n");
  process.exit(2);
}
