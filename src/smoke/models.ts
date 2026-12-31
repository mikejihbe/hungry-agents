import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listModels, listsModels } from "../collectors/models.js";
import { isModelPattern, KNOWN_MODELS, newestModel } from "../config/models.js";
import { resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import { prepareSessionLaunch, sessionPromptArgs } from "../session/launch-request.js";
import { type AccountSpec, CAPABILITY_TIERS } from "../types.js";
import { checksAbout, errorText, type SmokeCheck } from "./types.js";

const KNOWN_MODELS_FILE = "src/config/known-models.json";
const TURN_TIMEOUT_MS = 120_000;
const MARKER = "SMOKED-MODEL";

const setModel = (account: AccountSpec, tier: string) =>
  `hungry-agents account model ${account.id} --tier ${tier} --model <id>`;

/** Whether each tier's model is one the account's CLI lists, and whether the CLI lists any we have not seen. */
export async function modelListChecks(account: AccountSpec): Promise<SmokeCheck[]> {
  const harness = account.cli;
  if (!listsModels(harness)) return [];
  const check = checksAbout(`${account.id}:models`, { harness });
  let ids: string[];
  try {
    ids = await listModels(account);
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
  const promptArgs = sessionPromptArgs(harness, `Reply with only: ${MARKER}`, { headless: true });
  const seen = new Set<string>();
  const tiers = CAPABILITY_TIERS.flatMap((tier) => {
    const spec = account.models[tier];
    if (!spec) return [];
    const { model, effort } = spec;
    const key = `${model} ${effort}`;
    if (seen.has(key)) return [];
    seen.add(key);
    // Test the configured Claude model even when an ordinary launch would downgrade it.
    const cliArgs = harness === "claude" && model && !isModelPattern(model)
      ? [...promptArgs.cliArgs, "--model", model]
      : promptArgs.cliArgs;
    return [{ tier, label: model ?? "(CLI default)", cliArgs }];
  });
  return Promise.all(
    tiers.map(async ({ tier, label, cliArgs }) => {
      const { argv, env, cleanup } = prepareSessionLaunch(bundles, {
        ...promptArgs, cli: harness, accountId: account.id, tier, cliArgs, maxRollovers: 0,
      });
      try {
        const turn = promisify(execFile)(bundles.nodeExecPath, argv, { env, timeout: TURN_TIMEOUT_MS });
        turn.child.stdin?.end();
        const { stdout } = await turn;
        return check(tier, stdout.includes(MARKER), `${label}: ${stdout.trim().slice(-120)}`);
      } catch (err) {
        const { stdout = "", stderr = "" } = err as { stdout?: string; stderr?: string };
        const said = `${stderr}\n${stdout}`.trim().slice(-300) || errorText(err);
        return check(tier, "fail", `${label}: ${said}`, { hint: setModel(account, tier) });
      } finally {
        cleanup();
      }
    }),
  );
}
