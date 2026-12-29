import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { isModelPattern, modelListFile, readModelList } from "../config/models.js";
import { codexHome, withCodexAppServer } from "../harness/codex-app-server.js";
import { commandFor, findBinary } from "../harness/find-binary.js";
import { type HungryPaths, toSafeFileSlug } from "../paths.js";
import { atomicWriteJson } from "../state/fs-store.js";
import { type AccountSpec, HARNESS_BINARY_NAMES, type HarnessId } from "../types.js";
import { grokAccountEnv, grokProbeArgs } from "./grok.js";

const LIST_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
const LIST_TIMEOUT_MS = 10_000;

/** CLIs that list their models. Claude Code does not, and its aliases follow new versions. */
export const LISTS_MODELS: HarnessId[] = ["grok", "agy", "cursor", "codex"];

/** Ids start their line, after a bullet in Grok's list. */
export function parseModelList(text: string): string[] {
  // Signed out, Grok exits 0 with a shorter, older list.
  if (/not (authenticated|logged in|signed in)/i.test(text)) throw new Error("signed out");
  const ids = [...text.matchAll(/^\s*(?:[*-]\s+)?([a-z][\w.]*(?:-[\w.]+)+)(?=\s|$)/gm)].map((match) => match[1]!);
  if (ids.length === 0) throw new Error("no model ids in the answer");
  return ids;
}

/** Asks the account's CLI which models it can run. */
export async function listModels(account: AccountSpec, paths: HungryPaths): Promise<string[]> {
  const name = HARNESS_BINARY_NAMES[account.cli];
  const binary = account.collector_options.binary ?? findBinary(name);
  if (!binary) throw new Error(`${name} not found on PATH`);
  if (account.cli === "codex") {
    // No `models` command: its app-server answers instead.
    const home = codexHome(account, account.profile_dir ?? join(paths.profilesDir, toSafeFileSlug(account.id)));
    const env = { ...process.env, ...account.env, CODEX_HOME: home };
    const { data } = await withCodexAppServer(binary, env, LIST_TIMEOUT_MS, (call) =>
      call<{ data: { id: string }[] }>("model/list", {}),
    );
    if (data.length === 0) throw new Error("no model ids in the answer");
    return data.map((model) => model.id);
  }
  const grok = account.cli === "grok";
  const listing = promisify(execFile)(...commandFor(binary, ["models", ...(grok ? grokProbeArgs(account, paths) : [])]), {
    env: { ...process.env, ...account.env, ...(grok ? grokAccountEnv(account, paths) : {}) },
    timeout: LIST_TIMEOUT_MS,
  });
  listing.child.stdin?.end();
  const { stdout, stderr } = await listing;
  return parseModelList(`${stdout}\n${stderr}`);
}

/** Rereads each list that is a day old, for accounts whose models leave the version open. */
export async function refreshModelLists(accounts: AccountSpec[], paths: HungryPaths): Promise<void> {
  const stale = accounts.filter((account) => {
    if (!account.enabled || !LISTS_MODELS.includes(account.cli)) return false;
    if (!Object.values(account.models).some((spec) => isModelPattern(spec.model))) return false;
    const list = readModelList(paths, account.id);
    return !list || Date.now() - list.checked_at_ms > (list.ok ? LIST_TTL_MS : RETRY_AFTER_FAILURE_MS);
  });
  await Promise.all(
    stale.map(async (account) => {
      const models = await listModels(account, paths).catch(() => null);
      atomicWriteJson(modelListFile(paths, account.id), {
        checked_at_ms: Date.now(),
        ok: models !== null,
        models: models ?? readModelList(paths, account.id)?.models ?? [],
      });
    }),
  );
}
