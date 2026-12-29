import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isModelPattern, modelListFile, readModelList } from "../config/models.js";
import { codexEnv, grokEnv, unsignedEnv } from "../harness/account-home.js";
import { withCodexAppServer } from "../harness/codex-app-server.js";
import { commandFor, findBinary } from "../harness/find-binary.js";
import type { HungryPaths } from "../paths.js";
import { atomicWriteJson } from "../state/fs-store.js";
import { type AccountSpec, HARNESS_BINARY_NAMES, type HarnessId } from "../types.js";
import { grokProbeArgs } from "./grok.js";

const LIST_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
const LIST_TIMEOUT_MS = 10_000;

/** Ids start their line, after a bullet in Grok's list. */
export function parseModelList(text: string): string[] {
  // Signed out, Grok exits 0 with a shorter, older list.
  if (/not (authenticated|logged in|signed in)/i.test(text)) throw new Error("signed out");
  const ids = [...text.matchAll(/^\s*(?:[*-]\s+)?([a-z][\w.]*(?:-[\w.]+)+)(?=\s|$)/gm)].map((match) => match[1]!);
  if (ids.length === 0) throw new Error("no model ids in the answer");
  return ids;
}

type Lister = (account: AccountSpec, binary: string) => Promise<string[]>;

/** Grok, agy and cursor print their list from a `models` command. */
const fromCommand =
  (args: (account: AccountSpec) => string[] = () => [], env: (account: AccountSpec) => NodeJS.ProcessEnv = () => ({})): Lister =>
  async (account, binary) => {
    const listing = promisify(execFile)(...commandFor(binary, ["models", ...args(account)]), {
      env: { ...unsignedEnv(), ...account.env, ...env(account) },
      timeout: LIST_TIMEOUT_MS,
    });
    listing.child.stdin?.end();
    const { stdout, stderr } = await listing;
    return parseModelList(`${stdout}\n${stderr}`);
  };

/** How each CLI that lists its models is asked. Claude Code does not, and its aliases follow new versions. */
const LISTERS: Partial<Record<HarnessId, Lister>> = {
  grok: fromCommand(grokProbeArgs, grokEnv),
  agy: fromCommand(),
  cursor: fromCommand(),
  // No `models` command: its app-server answers instead.
  async codex(account, binary) {
    const { data } = await withCodexAppServer(binary, codexEnv(account), LIST_TIMEOUT_MS, (call) =>
      call<{ data: { id: string }[] }>("model/list", {}),
    );
    if (data.length === 0) throw new Error("no model ids in the answer");
    return data.map((model) => model.id);
  },
};

export const listsModels = (cli: HarnessId): boolean => cli in LISTERS;

/** Asks the account's CLI which models it can run. */
export async function listModels(account: AccountSpec): Promise<string[]> {
  const name = HARNESS_BINARY_NAMES[account.cli];
  const lister = LISTERS[account.cli];
  if (!lister) throw new Error(`${name} does not list its models`);
  const binary = account.collector_options.binary ?? findBinary(name);
  if (!binary) throw new Error(`${name} not found on PATH`);
  return lister(account, binary);
}

/** Rereads each list that is a day old, for accounts whose models leave the version open. */
export async function refreshModelLists(accounts: AccountSpec[], paths: HungryPaths): Promise<void> {
  const stale = accounts.filter((account) => {
    if (!account.enabled || !listsModels(account.cli)) return false;
    if (!Object.values(account.models).some((spec) => isModelPattern(spec.model))) return false;
    const list = readModelList(paths, account.id);
    return !list || Date.now() - list.checked_at_ms > (list.ok ? LIST_TTL_MS : RETRY_AFTER_FAILURE_MS);
  });
  await Promise.all(
    stale.map(async (account) => {
      // Signed out, offline or no CLI: the last list that could be read stays.
      const models = await listModels(account).catch(() => null);
      atomicWriteJson(modelListFile(paths, account.id), {
        checked_at_ms: Date.now(),
        ok: models !== null,
        models: models ?? readModelList(paths, account.id)?.models ?? [],
      });
    }),
  );
}
