/**
 * The smoke matrix sets this in a child's environment. A child can only report
 * the codes if the harness really put our text in front of the model.
 */
export const CANARY_ENV = "HUNGRY_AGENTS_SMOKE_CANARY";

export type CanaryChannel = "session" | "turn";

export function canaryCode(seed: string, channel: CanaryChannel): string {
  return `${channel === "session" ? "S" : "T"}-${seed}`;
}

export function canaryNote(
  channel: CanaryChannel,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const seed = env[CANARY_ENV]?.trim();
  return seed ? `[hungry-agents] Smoke canary: ${canaryCode(seed, channel)}` : null;
}

/** Set by the smoke matrix to have a child's lease treated as draining. */
export const SMOKE_DRAIN_ENV = "HUNGRY_AGENTS_SMOKE_DRAIN";
