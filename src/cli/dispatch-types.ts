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
}