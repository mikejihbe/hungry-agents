import { join } from "node:path";
import { type HungryPaths, toSafeFileSlug } from "../paths.js";

/** Its mtime is when the provider was last asked about an account. */
export function probeStampPath(paths: HungryPaths, accountId: string): string {
  return join(paths.stateDir, `probe-${toSafeFileSlug(accountId)}.stamp`);
}
