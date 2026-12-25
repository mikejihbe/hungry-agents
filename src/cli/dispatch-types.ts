import { CapabilityTier, HarnessId } from "../types.js";

export interface DispatchOptions {
  tier?: CapabilityTier;
  cli?: HarnessId;
  prompt?: string;
  specFile?: string;
  resumeLeaseId?: string;
  maxRollovers?: number;
  extraArgs?: string[];
  /** Markdown file seeded into an interactive TUI launch (does not claim a parent lease). */
  importContextFile?: string;
  interactiveSeed?: string;
  /** Run this model and effort instead of the tier's. */
  modelOverride?: { cli: HarnessId; model: string; effort?: string };
  /** Register the launched session under `parentLeaseId` as a child. */
  attachAsChild?: boolean;
  /** New lease is a child of this orchestration parent (see spawn --parent-lease). */
  parentLeaseId?: string;
  /** Harness to use while it has quota; unlike `cli`, others are used when it has none. */
  preferredCli?: HarnessId;
  /** Account to use while it has quota, e.g. the one that owns a resumed session. */
  preferredAccountId?: string;
}