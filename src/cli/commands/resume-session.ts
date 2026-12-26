import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../../config/schema.js";
import { HungryPaths } from "../../paths.js";
import { FsStateStore } from "../../state/fs-store.js";
import { parseCliFlag, parseTierFlag } from "../flags.js";
import { runDispatch } from "../dispatch.js";
import {
  buildImportedSessionMarkdown,
  isLikelyHungryLeaseId,
  locateProviderSession,
  tierForModel,
  writeImportedSessionHandoff,
} from "../../session/cross-provider-resume.js";
import { resolveResumeParent } from "../../orchestration/attach.js";
import { leaseNotFound } from "../errors.js";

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
      "parent-lease": { type: "string" },
      json: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const sessionId = positionals[0]?.trim();
  if (!sessionId) {
    throw new Error(
      "Usage: hungry-agents resume-session <session-id> [--tier <t>] [--cli <harness>] [--parent-lease <lease-id>] [--dry-run] [--json]",
    );
  }

  const config = loadConfig(paths);
  let parentLeaseId =
    typeof values["parent-lease"] === "string"
      ? values["parent-lease"].trim()
      : "";
  const store = new FsStateStore(paths);
  parentLeaseId = store.expandLeaseId(parentLeaseId);
  if (parentLeaseId) {
    if (!store.getLease(parentLeaseId)) {
      throw leaseNotFound(parentLeaseId, "Parent lease");
    }
    if (isLikelyHungryLeaseId(sessionId) && sessionId === parentLeaseId) {
      throw new Error("session-id and --parent-lease cannot be the same lease id");
    }
  }
  const harnessFilter = parseCliFlag(
    typeof values.cli === "string" ? values.cli : undefined,
  );
  if (isLikelyHungryLeaseId(sessionId) && store.getLease(sessionId)) {
    process.stderr.write(
      `[hungry-agents] "${sessionId}" is a Hungry Agents lease id. For quota handoffs use: hungry-agents resume <lease-id>\n`,
    );
  }

  // `--cli` picks the harness to start on, not where the session is looked for.
  const located = locateProviderSession(config, paths, sessionId, {
    cli: harnessFilter ?? undefined,
  });
  if (!located) {
    throw new Error(
      `No session "${sessionId}" found across registered accounts (searched opencode, claude, grok, antigravity/agy).`,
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
    model: located.model ?? null,
    effort: located.effort ?? null,
    import_file: importFile,
    parent_lease_id: parentLeaseId || null,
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
    if (!values.json) {
      process.stderr.write(
        "[hungry-agents] Dry-run complete (no session started). Omit --dry-run to launch an interactive quota-routed session with this import.\n",
      );
    }
    return true;
  }

  const attachTo = resolveResumeParent(
    store,
    located.sessionId,
    parentLeaseId || undefined,
  );
  if (attachTo && !values.json) {
    process.stderr.write(
      `[hungry-agents] Attaching as a child of ${attachTo.slice(0, 8)}…\n`,
    );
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
    const targetCli = harnessFilter ?? located.sourceCli;
    // Keep the session's own model unless a tier was asked for.
    const keepModel =
      !values.tier && targetCli === located.sourceCli ? located.model : undefined;
    const tier = parseTierFlag(
      values.tier ??
        (keepModel
          ? (tierForModel(config.accounts, targetCli, keepModel) ?? undefined)
          : undefined),
      config.defaults.default_tier,
    );
    if (keepModel && !values.json) {
      process.stderr.write(
        `[hungry-agents] Keeping the session's model: ${keepModel}` +
          (located.effort ? ` (${located.effort} effort)` : "") +
          "\n",
      );
    }
    if (!values.json) {
      process.stderr.write(
        `[hungry-agents] Launching an interactive session, on ${targetCli} if it has quota (it will be asked to read the transcript)…\n`,
      );
    }
    const res = await runDispatch(
      {
        tier,
        cli: harnessFilter ?? undefined,
        preferredCli: targetCli,
        importContextFile: importFile,
        modelOverride: keepModel
          ? { cli: targetCli, model: keepModel, effort: located.effort }
          : undefined,
        preferredAccountId:
          targetCli === located.sourceCli
            ? (located.accountId ?? undefined)
            : undefined,
        parentLeaseId: attachTo ?? undefined,
        attachAsChild: Boolean(attachTo),
        interactiveSeed: attachTo
          ? "Continue where the imported session left off. You are a child of an orchestration parent: report status and results with MCP post_to_parent or hungry-agents agents post."
          : "Continue where the imported session left off.",
      },
      paths,
    );
    if (values.json) {
      process.stdout.write(JSON.stringify({ ...report, dispatch: res }, null, 2) + "\n");
    }
    if (!res.ok) {
      const last = res.attempts.at(-1);
      const detail =
        last != null
          ? `last attempt: ${last.cli} account ${last.account_id}, exit ${last.exit_code}`
          : "no launch attempts recorded";
      throw new Error(`Failed to open interactive session (${detail}).`);
    }
  } finally {
    process.chdir(prevCwd);
  }

  return true;
}