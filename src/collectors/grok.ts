import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { HungryPaths } from "../paths.js";
import { commandFor, findBinary } from "../harness/find-binary.js";
import type { AccountSpec } from "../types.js";
import { clampFraction, parseTimestamp, percentReading, ProbeFailure, runProbe } from "./probe.js";
import type { CollectorRunResult } from "./types.js";

type Json = Record<string, unknown>;

const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
/** Amounts arrive as `{ val: cents }`. */
const cents = (value: unknown): number | null => number((value as { val?: unknown } | null | undefined)?.val);
const ratio = (used: number | null, limit: number | null): number | null =>
  used !== null && limit !== null && limit > 0 ? used / limit : null;
const percent = (n: number | null): number | null => (n === null ? null : n / 100);
const firstNumber = (from: Json, ...keys: string[]): number | null =>
  keys.map((key) => number(from[key])).find((n) => n !== null) ?? null;

interface GrokBillingMetrics {
  usedFraction: number | null;
  resetsAtMs: number | null;
}

/** grok 1.x: a credits percentage, else included spend, else on-demand spend. */
function readCreditsConfig(result: Json): GrokBillingMetrics | null {
  const config = (result["config"] ?? result) as Json;
  const credits =
    percent(firstNumber(config, "creditUsagePercent", "credit_usage_percent")) ??
    ratio(cents(config["used"]), cents(config["monthlyLimit"])) ??
    ratio(cents(config["onDemandUsed"]), cents(config["onDemandCap"]));
  if (credits === null) return null;
  const period = config["currentPeriod"] as Json | undefined;
  return {
    usedFraction: clampFraction(credits),
    resetsAtMs:
      parseTimestamp(period?.["end"]) ?? parseTimestamp(config["billingPeriodEnd"]) ?? parseTimestamp(period?.["start"]),
  };
}

function readFlatPayload(result: Json): GrokBillingMetrics | null {
  const usage = result["usage"] as Json | undefined;
  const spent = ratio(cents(usage?.["totalUsed"]), cents(result["monthlyLimit"]));
  if (spent === null) return null;
  const cycle = result["billingCycle"] as Json | undefined;
  return {
    usedFraction: clampFraction(spent),
    resetsAtMs: parseTimestamp(cycle?.["billingPeriodEnd"]) ?? parseTimestamp(cycle?.["billingPeriodStart"]),
  };
}

/** Legacy generic shapes (CodexBar-documented `usage.primary` style). */
function readLegacyUsage(result: Json): GrokBillingMetrics {
  const usage = result["usage"] as Json | undefined;
  const primary = (usage?.["primary"] ?? usage?.["weekly"] ?? usage ?? {}) as Json;
  const utilization = number(primary["utilization"]);
  const remaining = number(primary["remaining_fraction"]) ?? percent(number(primary["remainingPercent"]));
  const used =
    percent(firstNumber(primary, "usedPercent", "used_percent")) ??
    (utilization !== null && utilization > 1 ? utilization / 100 : utilization) ??
    (remaining === null ? null : 1 - remaining);
  const reset = ["resetsAt", "resets_at", "resetTime", "reset_time"].map((key) => primary[key]).find((v) => v != null);
  return { usedFraction: used === null ? null : clampFraction(used), resetsAtMs: parseLegacyReset(reset) };
}

/** Epoch seconds, epoch ms or a date. */
function parseLegacyReset(reset: unknown): number | null {
  if (typeof reset !== "number" || !(reset > 0)) return parseTimestamp(reset);
  return reset < 1e12 ? reset * 1000 : reset;
}

/** Grok has changed this payload several times; the newest shape that fits wins. */
export const extractGrokBillingMetrics = (result: Json): GrokBillingMetrics =>
  readCreditsConfig(result) ?? readFlatPayload(result) ?? readLegacyUsage(result);

const grokProfileDir = (account: AccountSpec, paths: HungryPaths): string =>
  account.profile_dir ?? join(paths.profilesDir, account.id);

/** GROK_HOME isolates sign-in and sessions while HOME keeps ~/.gitconfig and ~/.ssh. */
export function grokAccountEnv(account: AccountSpec, paths: HungryPaths) {
  const GROK_HOME = account.env["GROK_HOME"] ?? join(grokProfileDir(account, paths), "grok");
  return { GROK_HOME, GROK_AUTH_PATH: account.env["GROK_AUTH_PATH"] ?? join(GROK_HOME, "auth.json") };
}

/** Keeps a check off the default ~/.grok/leader.sock. */
export const grokProbeArgs = (account: AccountSpec, paths: HungryPaths): string[] => [
  "--leader-socket",
  join(grokProfileDir(account, paths), "leader-probe.sock"),
];

/** Asks a private `grok agent stdio` for the account's billing over JSON-RPC. */
function requestGrokBilling(account: AccountSpec, binary: string, socketArgs: string[], env: NodeJS.ProcessEnv): Promise<Json> {
  const timeoutMs = account.collector_options.timeout_ms ?? 7000;
  const manually = `via: hungry-agents set-quota ${account.id} <window> <pct>`;
  return new Promise((resolve, reject) => {
    const child = spawn(...commandFor(binary, ["agent", "stdio", ...socketArgs]), {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stop = () => {
      clearTimeout(timer);
      child.kill("SIGTERM");
    };
    const fail = (failure: Error) => {
      stop();
      reject(failure);
    };
    const timer = setTimeout(
      () => fail(new ProbeFailure("unreachable", `grok agent stdio timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    const send = (id: number, method: string, params: Json) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);

    const receive = (line: string) => {
      let msg: { id?: number; result?: Json; error?: { code?: number; message?: string } };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        return; // a log line
      }
      if (msg.id === 1 && msg.result) {
        send(2, "_x.ai/billing", {});
      } else if (msg.id === 2 && msg.error) {
        const { code, message } = msg.error;
        fail(
          code === -32601
            ? new ProbeFailure(
                "unsupported",
                "grok billing RPC is unavailable — the unified Grok Build CLI (2.x) removed the _x.ai/billing ACP " +
                  `extension. Record usage manually ${manually}`,
                { debug_payload: msg },
              )
            : new ProbeFailure(
                "parse_err",
                `grok _x.ai/billing RPC error (${code ?? "?"}): ${message ?? "unknown"}. Update manually ${manually}`,
                { debug_payload: msg },
              ),
        );
      } else if (msg.id === 2 && msg.result) {
        stop();
        resolve(msg.result);
      }
    };

    let pending = "";
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.stdout.on("data", (chunk: Buffer) => {
      const lines = (pending + chunk.toString("utf8")).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.trim().startsWith("{")) receive(line);
    });
    child.on("error", fail);
    child.on("close", (code) =>
      fail(
        new ProbeFailure(
          /auth|login|token/i.test(stderr) ? "auth_err" : "unreachable",
          stderr.trim().slice(0, 240) || `grok agent stdio exited early with code ${code ?? "?"}`,
        ),
      ),
    );
    send(1, "initialize", {
      protocolVersion: 1,
      clientInfo: { name: "hungry-agents", version: "0.1.0" },
      capabilities: {},
    });
  });
}

export function collectGrokQuota(account: AccountSpec, paths: HungryPaths): Promise<CollectorRunResult> {
  return runProbe(account, async () => {
    const binary = account.collector_options.binary ?? findBinary("grok");
    if (!binary) throw new ProbeFailure("unreachable", "grok binary not found on PATH");

    mkdirSync(grokProfileDir(account, paths), { recursive: true });
    const signIn = grokAccountEnv(account, paths);
    const authFile = signIn.GROK_AUTH_PATH;
    if (!existsSync(authFile) && !account.env["GROK_OAUTH_TOKEN"] && !account.env["XAI_API_KEY"]) {
      throw new ProbeFailure(
        "auth_err",
        `No Grok credentials in isolated profile (${authFile}). Run: hungry-agents login ${account.id}`,
      );
    }

    const billing = await requestGrokBilling(account, binary, grokProbeArgs(account, paths), {
      ...process.env,
      ...signIn,
      ...account.env,
    });
    const { usedFraction, resetsAtMs } = extractGrokBillingMetrics(billing);
    if (usedFraction === null) {
      const tier = billing["subscription_tier"];
      const tierNote =
        typeof tier === "string"
          ? ` (subscription_tier=${tier}; free-tier accounts have no quota to pace)`
          : "";
      throw new ProbeFailure(
        "parse_err",
        `grok _x.ai/billing response did not include recognizable usage percentage.${tierNote} ` +
          `Set quota manually via: hungry-agents set-quota ${account.id} <window> <pct>`,
        { debug_payload: billing },
      );
    }
    return {
      readings: account.windows.map((w) => percentReading(w.id, usedFraction, resetsAtMs)),
      debug_payload: billing,
    };
  });
}
