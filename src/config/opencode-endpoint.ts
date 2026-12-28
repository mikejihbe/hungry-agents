import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface OpenCodeEndpoint {
  /** Provider root URL without a trailing /v1 (hungry-agents appends /v1). */
  baseUrl: string;
  apiKey?: string | undefined;
  /** Default model as "provider/model", e.g. "omlx/Qwen4-35B-A3B". */
  model?: string;
}

interface OpenCodeProviderConfig {
  npm?: string;
  options?: { baseURL?: string; apiKey?: string };
}

interface OpenCodeUserConfig {
  model?: string;
  provider?: Record<string, OpenCodeProviderConfig>;
}

/** Candidate user-level opencode config paths, in priority order. */
function openCodeConfigCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const candidates: string[] = [];
  const xdg = env["XDG_CONFIG_HOME"]?.trim();
  const configDir = xdg && xdg.length > 0 ? xdg : join(home, ".config");
  candidates.push(join(configDir, "opencode", "opencode.json"));
  candidates.push(join(configDir, "opencode", "opencode.jsonc"));
  const explicit = env["OPENCODE_CONFIG"]?.trim();
  if (explicit) candidates.unshift(explicit);
  return candidates;
}

export function stripTrailingV1(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function parseModelRef(
  modelRef: string,
  providers: Record<string, OpenCodeProviderConfig> | undefined,
): { providerKey: string; modelId: string } | null {
  const slash = modelRef.indexOf("/");
  if (slash <= 0 || slash === modelRef.length - 1) return null;
  const providerKey = modelRef.slice(0, slash);
  if (providers && !providers[providerKey]) return null;
  return { providerKey, modelId: modelRef.slice(slash + 1) };
}

/** The endpoint behind this config's default model, or null when it names no usable one. */
function readEndpoint(configPath: string): OpenCodeEndpoint | null {
  let parsed: OpenCodeUserConfig;
  try {
    // Tolerate JSONC-style comments in opencode.jsonc.
    parsed = JSON.parse(readFileSync(configPath, "utf8").replace(/^\s*\/\/.*$/gm, "")) as OpenCodeUserConfig;
  } catch {
    return null;
  }
  if (typeof parsed.model !== "string" || !parsed.provider) return null;
  const ref = parseModelRef(parsed.model, parsed.provider);
  if (!ref) return null;
  const { baseURL, apiKey } = parsed.provider[ref.providerKey]?.options ?? {};
  if (typeof baseURL !== "string" || !baseURL.trim()) return null;
  return {
    baseUrl: stripTrailingV1(baseURL.trim()),
    apiKey: typeof apiKey === "string" && apiKey ? apiKey : undefined,
    model: `${ref.providerKey}/${ref.modelId}`,
  };
}

/**
 * Detects the endpoint opencode would use if run bare on this machine:
 * the provider behind the user config's default model (baseURL + apiKey),
 * normalized to a root URL without /v1. Returns null when no usable
 * config or baseURL is found.
 */
export function detectOpenCodeEndpoint(options?: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  configPath?: string;
}): OpenCodeEndpoint | null {
  const paths = options?.configPath ? [options.configPath] : openCodeConfigCandidates(options?.env, options?.home);
  for (const configPath of paths) {
    const endpoint = readEndpoint(configPath);
    if (endpoint) return endpoint;
  }
  return null;
}
