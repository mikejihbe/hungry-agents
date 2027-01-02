import { watchForChildMail } from "../../hooks/mail-watch.js";
import {
  runAgentsPost,
  runAgentsSend,
  runAgentsStatus,
  runAgentsTail,
  runAgentsVacuum,
} from "../../orchestration/agents-cli.js";
import { closeChild } from "../../orchestration/close.js";
import { resolveRootLeaseId } from "../../orchestration/root-lease.js";
import { buildSessionTree } from "../../orchestration/session-list.js";
import { runSpawn } from "../../orchestration/spawn.js";
import { runSupervisorMain } from "../../orchestration/supervisor.js";
import { listTerminalBackends } from "../../orchestration/terminal-backends/registry.js";
import { DELIVER_MODES, MESSAGE_KINDS, RESULT_OUTCOMES } from "../../orchestration/types.js";
import { isMoving } from "../../session/rotation.js";
import {
  type Command,
  command,
  flag,
  JSON_FLAG,
  option,
  parseChoice,
  ROUTING_OPTIONS,
  say,
  sayJson,
} from "../command.js";
import { formatSessionTree } from "../session-tree-view.js";
import { supportsColor } from "../terminal.js";

const SENDER_OPTIONS = {
  "from-lease": option("<lease>", "Default: env HUNGRY_AGENTS_LEASE_ID"),
  "metadata-json": option("<json>"),
  ...JSON_FLAG,
};

export const AGENT_COMMANDS: Record<string, Command> = {
  spawn: command({
    summary: "Start a quota-routed child under the current session",
    usage: ["spawn [options] [-- <harness args...>]"],
    options: {
      ...ROUTING_OPTIONS,
      prompt: option("<text>", "First prompt"),
      "spec-file": option("<path>", "Read the prompt from a file"),
      "parent-lease": option("<id>", "Default: env HUNGRY_AGENTS_LEASE_ID"),
      "terminal-backend": option("<id>", "hooks_only | internal | rex (default: hooks_only, or rex inside Rex)"),
      detach: flag("Run in the background (required for rex and internal)"),
      interactive: flag("Force a TUI"),
      headless: flag("Force a one-shot run"),
      "no-focus": flag("Open the Rex window without focusing it"),
      label: option("<text>", "Harness session name (Rex sidebar uses a brief summary of --prompt)"),
      ...JSON_FLAG,
    },
    notes: [
      "Inside agy, run spawn from an unsandboxed shell when Rex or ~/.config must be reachable.",
      "Args after -- go to the harness as given. They are not enforced if the session moves to another harness.",
    ],
    examples: [
      'spawn --tier low --prompt "Summarize the diff" --detach',
      "spawn --tier high --spec-file task.md --cli grok --detach --json",
    ],
    passthrough: true,
    async run({ paths, store, values, tier, cli, passthrough }) {
      const parent = values["parent-lease"]?.trim();
      const res = await runSpawn(
        {
          tier,
          cli,
          prompt: values.prompt,
          specFile: values["spec-file"],
          parent_lease_id: parent === undefined ? undefined : store.expandLeaseId(parent),
          terminal_backend: values["terminal-backend"],
          detach: values.detach === true,
          interactive: values.interactive,
          headless: values.headless,
          focus: values["no-focus"] ? false : undefined,
          label: values.label,
          extraArgs: passthrough,
        },
        paths,
      );
      if (values.json) sayJson(res);
      // Without this a parent that omits --json never learns how to be woken.
      else if (res.next_step) say(`[hungry-agents] ${res.next_step}`);
      if (!res.ok) process.exitCode = 1;
    },
  }),

  supervise: command({
    summary: "Long-running supervisor for a root session (internal backend)",
    usage: ["supervise --root-lease <id>"],
    options: { "root-lease": option("<id>", "Required") },
    examples: ["supervise --root-lease 1a2b3c4d"],
    run({ paths, values }) {
      if (!values["root-lease"]) throw new Error("supervise requires --root-lease <lease-id>");
      runSupervisorMain(paths, values["root-lease"]);
    },
  }),

  agents: command({
    summary: "Messages and control between parent and child sessions",
    usage: ["agents <send|post|wait|status|tail|close|vacuum|backends> [options]"],
    notes: ['Run "hungry-agents agents <subcommand> --help" for its options.'],
    examples: ["agents status --all", 'agents post --kind result --outcome succeeded --body "done"'],
  }),

  "agents send": command({
    summary: "Send a message to a session",
    usage: ["agents send --to <lease> --body <text> [options]"],
    options: {
      to: option("<lease>", "Required"),
      body: option("<text>", "Required"),
      kind: option(`<${MESSAGE_KINDS.join("|")}>`, "Default: context"),
      deliver: option(`<${DELIVER_MODES.join("|")}>`),
      ...SENDER_OPTIONS,
    },
    examples: ['agents send --to 1a2b3c4d --kind nudge --body "status?"'],
    async run({ paths, store, values }) {
      const { to, body, kind, deliver } = values;
      if (to === undefined || body === undefined) throw new Error("agents send requires --to <lease> --body <text>");
      const res = await runAgentsSend(store, paths, {
        to_lease_id: to,
        body,
        kind: kind ? parseChoice(kind, MESSAGE_KINDS, "--kind") : undefined,
        deliver: deliver ? parseChoice(deliver, DELIVER_MODES, "--deliver") : undefined,
        from_lease_id: values["from-lease"],
        metadata_json: values["metadata-json"],
      });
      if (values.json) return sayJson(res);
      const wake = res.terminal_deliver;
      const woken = !wake ? "" : wake.delivered ? " [terminal wake ok]" : ` [terminal: ${wake.detail}]`;
      say(`Sent ${res.message_id} (root=${res.root_lease_id})${woken}`);
    },
  }),

  "agents post": command({
    summary: "Report to your parent session",
    usage: ["agents post --body <text> [options]"],
    options: {
      body: option("<text>", "Required"),
      kind: option("<status|result|question>", "Default: status"),
      outcome: option(`<${RESULT_OUTCOMES.join("|")}>`, "Required with --kind result"),
      "spawn-id": option("<id>"),
      ...SENDER_OPTIONS,
    },
    examples: ['agents post --kind result --outcome succeeded --body "Tests pass"'],
    run({ paths, store, values }) {
      const { body, kind, outcome } = values;
      if (body === undefined) throw new Error("agents post requires --body <text>");
      const res = runAgentsPost(store, paths, {
        body,
        kind: kind ? parseChoice(kind, MESSAGE_KINDS, "--kind") : undefined,
        outcome: outcome ? parseChoice(outcome, RESULT_OUTCOMES, "--outcome") : undefined,
        spawn_id: values["spawn-id"],
        from_lease_id: values["from-lease"],
        metadata_json: values["metadata-json"],
      });
      if (values.json) sayJson(res);
      else say(`Posted ${res.message_id} (root=${res.root_lease_id})`);
    },
  }),

  "agents wait": command({
    summary: "Block until a child posts a result or question, print it, exit",
    usage: ["agents wait [--lease <lease>]"],
    options: { lease: option("<lease>", "Default: env HUNGRY_AGENTS_LEASE_ID") },
    notes: ["Non-Claude parents run this as a background command so completion wakes them."],
    examples: ["agents wait"],
    async run({ paths, store, values }) {
      const leaseId = values.lease ? store.expandLeaseId(values.lease) : process.env["HUNGRY_AGENTS_LEASE_ID"];
      if (!leaseId) throw new Error("agents wait requires HUNGRY_AGENTS_LEASE_ID or --lease");
      const mail = await watchForChildMail({ leaseId, store, paths });
      if (mail) return say(mail);
      const lease = store.getLease(leaseId);
      say(
        lease && isMoving(store, lease)
          ? "Stopped waiting: this session is moving to another account, and gets its children's results there. Do not wait again; end your turn once your handoff is written."
          : "No child results to wait for, or another wait is already running.",
      );
    },
  }),

  "agents status": command({
    summary: "Child health, or every session with --all",
    usage: ["agents status [--root <lease>] [--all] [--done] [--json]"],
    options: {
      root: option("<lease>"),
      all: flag("Every session, by title and terminal"),
      done: flag("Include finished sessions"),
      ...JSON_FLAG,
    },
    notes: ["Lease ids may be shortened to any unique prefix."],
    examples: ["agents status", "agents status --all --done"],
    run({ paths, store, values }) {
      const root = values.root === undefined ? undefined : store.expandLeaseId(values.root);
      if (values.json) return sayJson(runAgentsStatus(store, paths, { root_lease_id: root, all: values.all }));
      // Inside a session, default to its own tree; otherwise show every session.
      const actor = process.env["HUNGRY_AGENTS_LEASE_ID"]?.trim();
      const scope = values.all ? undefined : (root ?? (actor ? resolveRootLeaseId(store, actor) : undefined));
      const tree = buildSessionTree(store, paths);
      process.stdout.write(
        formatSessionTree(scope ? tree.filter((node) => node.lease_id === scope) : tree, {
          showDone: values.done || Boolean(scope),
          color: supportsColor(),
          columns: process.stdout.columns,
        }),
      );
    },
  }),

  "agents tail": command({
    summary: "A child's recent output, when a backend keeps one",
    usage: ["agents tail --child <lease> [--lines <n>] [--root <lease>] [--json]"],
    options: {
      child: option("<lease>", "Required"),
      lines: option("<n>", "Default 80"),
      root: option("<lease>"),
      ...JSON_FLAG,
    },
    examples: ["agents tail --child 1a2b3c4d --lines 40"],
    run({ paths, store, values }) {
      if (values.child === undefined) throw new Error("agents tail requires --child <lease-id>");
      const res = runAgentsTail(store, paths, {
        child_lease_id: store.expandLeaseId(values.child),
        lines: values.lines ? Number(values.lines) : undefined,
        root_lease_id: values.root,
      });
      if (values.json) return sayJson(res);
      if (res.path) process.stderr.write(`# ${res.source}: ${res.path}\n`);
      say(res.text);
    },
  }),

  "agents close": command({
    summary: "Stop an accepted child and close its window",
    usage: ["agents close --child <lease> [--force] [--json]"],
    options: {
      child: option("<lease>", "Required"),
      force: flag("Close it without a result, and any children it still has"),
      ...JSON_FLAG,
    },
    examples: ["agents close --child 1a2b3c4d"],
    async run({ paths, store, values }) {
      if (values.child === undefined) throw new Error("agents close requires --child <lease-id>");
      const res = await closeChild(store, paths, {
        child_lease_id: store.expandLeaseId(values.child),
        force: values.force,
      });
      if (values.json) sayJson(res);
      else for (const c of res.closed) say(`${c.child_lease_id.slice(0, 8)}… ${c.detail}`);
      if (!res.ok) process.exitCode = 1;
    },
  }),

  "agents vacuum": command({
    summary: "Delete old messages",
    usage: ["agents vacuum [--root <lease>] [--older-than-days <n>] [--no-compact] [--json]"],
    options: {
      root: option("<lease>"),
      "older-than-days": option("<n>", "Default 90"),
      "no-compact": flag("Do not shrink the database file"),
      ...JSON_FLAG,
    },
    examples: ["agents vacuum --older-than-days 30"],
    run({ paths, values }) {
      const res = runAgentsVacuum(paths, {
        root_lease_id: values.root,
        older_than_days: values["older-than-days"] ? Number(values["older-than-days"]) : undefined,
        compact: !values["no-compact"],
      });
      if (values.json) sayJson(res);
      else say(`Vacuumed ${res.messages} message(s) and ${res.acks} ack(s) older than ${res.cutoff_ms}.`);
    },
  }),

  "agents backends": command({
    summary: "List terminal backends",
    usage: ["agents backends [--json]"],
    options: JSON_FLAG,
    examples: ["agents backends"],
    run({ paths, values }) {
      const backends = listTerminalBackends(paths);
      if (values.json) return sayJson({ backends });
      for (const b of backends) say(`${b.available ? "[on]" : "[--]"} ${b.id.padEnd(12)} ${b.label}`);
    },
  }),
};
