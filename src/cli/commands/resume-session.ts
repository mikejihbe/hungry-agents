import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../../config/schema.js";
import { HungryPaths } from "../../paths.js";
import { parseCliFlag, parseTierFlag } from "../flags.js";
import { runDispatch } from "../dispatch.js";
import {
  buildImportedSessionMarkdown,
  isLikelyHungryLeaseId,
  locateProviderSession,
  writeImportedSessionHandoff,
} from "../../session/cross-provider-resume.js";

export async function tryResumeSessionCommand(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
  if (subcmd !== "resume-session") return false;

  const { values, positionals } = parseArgs({
    args: rawArgv.slice(1),
    options: {
      tier: { type: "string" },
      cli: { type: "string" },
      json: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const sessionId = positionals[0]?.trim();
  if (!sessionId) {
    throw new Error(
      "Usage: hungry-agents resume-session <session-id> [--tier <t>] [--cli <harness>] [--dry-run] [--json]",
    );
  }

  const config = loadConfig(paths);
  const harnessFilter = parseCliFlag(
    typeof values.cli === "string" ? values.cli : undefined,
  );

  if (isLikelyHungryLeaseId(sessionId)) {
    process.stderr.write(
      `[hungry-agents] "${sessionId}" looks like a Hungry Agents lease id. For quota handoffs use: hungry-agents resume <lease-id>\n`,
    );
  }

  const located = locateProviderSession(config, paths, sessionId, {
    cli: harnessFilter ?? undefined,
  });
  if (!located) {
    throw new Error(
      `No session "${sessionId}" found across registered accounts (searched opencode export, claude transcripts, grok export).`,
    );
  }

  const importMd = buildImportedSessionMarkdown(located);
  const importFile = writeImportedSessionHandoff(paths, sessionId, importMd);

  const report = {
    session_id: located.sessionId,
    source_cli: located.sourceCli,
    source_account: located.accountId,
    worktree_path: located.worktreePath,
    title: located.title,
    import_file: importFile,
    dry_run: Boolean(values["dry-run"]),
  };

  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stderr.write(
      `[hungry-agents] Located ${located.sourceCli} session ${located.sessionId.slice(0, 12)}…` +
        (located.accountId ? ` (${located.accountId})` : "") +
        (located.worktreePath ? ` @ ${located.worktreePath}` : "") +
        `\n[hungry-agents] Wrote transcript import → ${importFile}\n`,
    );
  }

  if (values["dry-run"]) {
    return true;
  }

  const prevCwd = process.cwd();
  if (located.worktreePath && existsSync(located.worktreePath)) {
    process.chdir(located.worktreePath);
    if (!values.json) {
      process.stderr.write(
        `[hungry-agents] Working directory → ${located.worktreePath}\n`,
      );
    }
  }

  try {
    const tier = parseTierFlag(values.tier, config.defaults.default_tier);
    const res = await runDispatch(
      {
        tier,
        cli: harnessFilter ?? undefined,
        importContextFile: importFile,
        interactiveSeed:
          "Continue where the imported session left off. The full prior transcript is attached below.",
      },
      paths,
    );
    if (values.json) {
      process.stdout.write(JSON.stringify({ ...report, dispatch: res }, null, 2) + "\n");
    }
    if (!res.ok) process.exitCode = 1;
  } finally {
    process.chdir(prevCwd);
  }

  return true;
}