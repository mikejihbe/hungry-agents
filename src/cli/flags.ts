import { CAPABILITY_TIERS, CapabilityTier, HARNESS_IDS, HarnessId } from "../types.js";

export function parseTierFlag(
  val: unknown,
  fallback: CapabilityTier,
): CapabilityTier {
  if (typeof val !== "string" || val === "") return fallback;
  if (!CAPABILITY_TIERS.includes(val as CapabilityTier)) {
    throw new Error(
      `Invalid --tier "${val}". Expected one of: ${CAPABILITY_TIERS.join(", ")}`,
    );
  }
  return val as CapabilityTier;
}

export function parseCliFlag(val: unknown): HarnessId | undefined {
  if (typeof val !== "string" || val === "") return undefined;
  if (!HARNESS_IDS.includes(val as HarnessId)) {
    throw new Error(
      `Invalid CLI "${val}". Expected one of: ${HARNESS_IDS.join(", ")}`,
    );
  }
  return val as HarnessId;
}