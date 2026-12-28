import type { AccountSpec, HarnessId, PermissionMode } from "../types.js";

/** How each harness is told to run tools without asking. */
const BYPASS_FLAG: Record<HarnessId, string> = {
  claude: "--dangerously-skip-permissions",
  grok: "--always-approve",
  agy: "--dangerously-skip-permissions",
  opencode: "--auto",
  cursor: "--force",
  codex: "--dangerously-bypass-approvals-and-sandbox",
};

/** Flags by which the caller has already chosen; ours would override or clash. */
const CALLER_CHOICE = [
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--permission-mode",
  "--always-approve",
  "--auto",
  "--force",
  "--yolo",
  "--auto-review",
];

/** Short or generic flags that mean a choice on one harness only. */
const HARNESS_CHOICE: Partial<Record<HarnessId, string[]>> = {
  cursor: ["-f"],
  codex: ["--dangerously-bypass-approvals-and-sandbox", "--sandbox", "-s", "--ask-for-approval", "-a", "--approve-for-me"],
};

/** The flag to launch with, or null to leave the harness asking as usual. */
export function permissionBypassFlag(params: {
  account: AccountSpec;
  defaultMode: PermissionMode;
  argv: string[];
}): string | null {
  if ((params.account.permission_mode ?? params.defaultMode) !== "bypass") return null;
  const choices = [...CALLER_CHOICE, ...(HARNESS_CHOICE[params.account.cli] ?? [])];
  const chosen = params.argv.some((arg) => choices.includes(arg.split("=", 1)[0]!));
  return chosen ? null : BYPASS_FLAG[params.account.cli];
}
