import { AccountSpec, HarnessId, PermissionMode } from "../types.js";

/** How each harness is told to run tools without asking. */
const BYPASS_FLAG: Record<HarnessId, string> = {
  claude: "--dangerously-skip-permissions",
  grok: "--always-approve",
  agy: "--dangerously-skip-permissions",
  opencode: "--auto",
  cursor: "--force",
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

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "bypass" || value === "prompt";
}

/** The flag to launch with, or null to leave the harness asking as usual. */
export function permissionBypassFlag(params: {
  account: AccountSpec;
  defaultMode: PermissionMode;
  argv: string[];
}): string | null {
  if ((params.account.permission_mode ?? params.defaultMode) !== "bypass") return null;
  const chosen = params.argv.some(
    (arg) =>
      CALLER_CHOICE.includes(arg.split("=", 1)[0]!) ||
      (params.account.cli === "cursor" && arg === "-f"),
  );
  return chosen ? null : BYPASS_FLAG[params.account.cli];
}
