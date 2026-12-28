import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LISTS_MODELS, listModels } from "../collectors/models.js";
import { isModelPattern, KNOWN_MODELS, newestModel } from "../config/models.js";
import { buildHeadlessArgs } from "../harness/argv.js";
import { resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import type { HungryPaths } from "../paths.js";
import { buildSessionLaunchEnv, buildSessionNodeArgv } from "../session/routed-launcher.js";
import { type AccountSpec, CAPABILITY_TIERS } from "../types.js";
import { checksAbout, errorText, type SmokeCheck } from "./types.js";

const KNOWN_MODELS_FILE = "src/config/known-models.json";
const TURN_TIMEOUT_MS = 120_000;
const MARKER = "SMOKED-MODEL";

const setModel = (account: AccountSpec, tier: string) =>
  `hungry-agents account model ${account.id} --tier ${tier} --model <id>`;

/** Whether each tier's model is one the account's CLI lists, and whether the CLI lists any we have not seen. */
export async function modelListChecks(account: AccountSpec, paths: HungryPaths): Promise<SmokeCheck[]> {
  const harness = account.cli;
  if (!LISTS_MODELS.includes(harness)) return [];
  const check = checksAbout(`${account.id}:models`, { harness });
  let ids: string[];
  try {
    ids = await listModels(account, paths);
  } catch (err) {
    const hint = `Sign in with \`hungry-agents login ${account.id}\`, or fix parseModelList if the list changed shape.`;
    return [check("list", "fail", errorText(err), { hint })];
  }
  const tiers = CAPABILITY_TIERS.flatMap((tier) => {
    const model = account.models[tier]?.model;
    if (!model) return [];
    const found = isModelPattern(model) ? newestModel(model, ids) : ids.find((id) => id === model);
    return [check(tier, Boolean(found), `${model} → ${found ?? "not listed"}`, { hint: setModel(account, tier) })];
  });
  // Cursor also sells other makers' models, which no tier uses.
  const known = KNOWN_MODELS[harness] ?? [];
  const makers = new Set(known.map((id) => id.split("-")[0]));
  const unseen = ids.filter((id) => makers.has(id.split("-")[0]) && !known.includes(id));
  return [
    ...tiers,
    check("new", unseen.length ? "warn" : "pass", unseen.length ? `New: ${unseen.join(", ")}` : "None", {
      hint: `Update ${KNOWN_MODELS_FILE}; see "When a new model appears" in AGENTS.md.`,
    }),
  ];
}

/** Runs one short turn on each tier's model, since a listed or aliased name can still be refused. */
export async function modelTurnChecks(account: AccountSpec): Promise<SmokeCheck[]> {
  const harness = account.cli;
  const check = checksAbout(`${account.id}:model_turn`, { harness });
  const bundles = resolveDistBundlePaths();
  const argv = buildSessionNodeArgv(bundles, harness, buildHeadlessArgs(harness, `Reply with only: ${MARKER}`));
  const seen = new Set<string>();
  const tiers = CAPABILITY_TIERS.filter((tier) => {
    const spec = account.models[tier];
    const key = `${spec?.model} ${spec?.effort}`;
    return spec && !seen.has(key) && seen.add(key);
  });
  return Promise.all(
    tiers.map(async (tier) => {
      const env = buildSessionLaunchEnv({ cli: harness, accountId: account.id, tier, cliArgs: [], maxRollovers: 0 });
      const model = account.models[tier]?.model ?? "(CLI default)";
      try {
        const turn = promisify(execFile)(bundles.nodeExecPath, argv, { env, timeout: TURN_TIMEOUT_MS });
        turn.child.stdin?.end();
        const { stdout } = await turn;
        return check(tier, stdout.includes(MARKER), `${model}: ${stdout.trim().slice(-120)}`);
      } catch (err) {
        const { stdout = "", stderr = "" } = err as { stdout?: string; stderr?: string };
        const said = `${stderr}\n${stdout}`.trim().slice(-300) || errorText(err);
        return check(tier, "fail", `${model}: ${said}`, { hint: setModel(account, tier) });
      }
    }),
  );
}
