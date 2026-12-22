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
  /** Register the launched session under `parentLeaseId` as a child. */
  attachAsChild?: boolean;
  /** New lease is a child of this orchestration parent (see spawn --parent-lease). */
  parentLeaseId?: string;
  /** Pin routing to this account when resuming a harness session from a known profile. */
  preferredAccountId?: string;
}