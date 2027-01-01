import type { HungryPaths } from "../paths.js";
import type { AccountSpec, DefaultsConfig } from "../types.js";
import { configChoices, hasConfigChoice } from "./choices.js";
import { chosenLimit } from "./mutate.js";
import { accountFromFields } from "./schema.js";

/**
 * A `grok` account's quota and tiers follow whoever its latest sign-in bills.
 * While that stays the same, they stay as the user set them.
 */
export function billGrokAccount(
  account: AccountSpec,
  onCursor: boolean,
  defaults: DefaultsConfig,
  paths: HungryPaths,
): AccountSpec {
  if (account.cli !== "grok" || onCursor === (account.collector === "cursor-dashboard")) return account;
  const collector = onCursor ? "cursor-dashboard" : undefined;
  const hardLimit = account.windows.find((w) => hasConfigChoice(w, "hard_limit"))?.hard_limit;
  const fields = {
    ...(configChoices(account) as Record<string, unknown>),
    use_harness_defaults: true,
    collector,
    windows: chosenLimit(account.cli, hardLimit, collector),
    models: undefined,
  };
  return accountFromFields(fields, paths, defaults);
}
