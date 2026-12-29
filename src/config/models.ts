import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type HungryPaths, toSafeFileSlug } from "../paths.js";
import type { AccountSpec, HarnessId, ModelTierSpec } from "../types.js";
import knownModels from "./known-models.json" with { type: "json" };

/** Ids each CLI listed when this was last updated, used until an account's own list is read. */
export const KNOWN_MODELS: Partial<Record<HarnessId, string[]>> = knownModels;

/** What an account's CLI said it can run. */
interface ModelList {
  checked_at_ms: number;
  /** False when the last check failed, which leaves the earlier `models` in place. */
  ok: boolean;
  models: string[];
}

export const modelListFile = (paths: HungryPaths, accountId: string): string =>
  join(paths.stateDir, "models", `${toSafeFileSlug(accountId)}.json`);

/** Null when nothing has been cached, or what was cannot be parsed. */
export function readModelList(paths: HungryPaths, accountId: string): ModelList | null {
  try {
    return JSON.parse(readFileSync(modelListFile(paths, accountId), "utf8")) as ModelList;
  } catch {
    return null;
  }
}

/** Whether a configured name leaves the version open, as in `gemini-*-neon-high`. */
export const isModelPattern = (model: string | undefined): model is string => model?.includes("*") ?? false;

/** Matches the ids a pattern covers. `*` is a version such as `4.7`, never a word or a date. */
export function modelPatternRegExp(pattern: string): RegExp {
  const literal = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${literal.join("(\\d{1,2}(?:[.-]\\d{1,2})*)")}$`);
}

/** The matching id with the highest version. */
export function newestModel(pattern: string, ids: string[]): string | undefined {
  const regExp = modelPatternRegExp(pattern);
  const version = (id: string) => id.match(regExp)?.[1];
  return ids
    .filter((id) => regExp.test(id))
    .sort((a, b) => version(b)!.localeCompare(version(a)!, "en", { numeric: true }))[0];
}

/**
 * A tier with its model's version filled in. The model is left out when the
 * account's CLI lists no match, so that the CLI's own default runs instead of an
 * id it would refuse.
 */
export function withCurrentModel(account: AccountSpec, spec: ModelTierSpec, paths: HungryPaths): ModelTierSpec {
  if (!isModelPattern(spec.model)) return spec;
  const listed = readModelList(paths, account.id)?.models;
  const ids = listed?.length ? listed : (KNOWN_MODELS[account.cli] ?? []);
  return { ...spec, model: newestModel(spec.model, ids) };
}
