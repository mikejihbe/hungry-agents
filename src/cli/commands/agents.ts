import { parseArgs } from "node:util";
import { HungryPaths } from "../../paths.js";
import { FsStateStore } from "../../state/fs-store.js";
import { listTerminalBackends } from "../../orchestration/terminal-backends/registry.js";
import { MessageKind, MESSAGE_KINDS, ResultOutcome } from "../../orchestration/types.js";
import {
  runAgentsPost,
  runAgentsSend,
  runAgentsStatus,
  runAgentsTail,
  runAgentsVacuum,
} from "../../orchestration/agents-cli.js";
import { watchForChildMail } from "../../hooks/mail-watch.js";
import { closeChild } from "../../orchestration/close.js";
import {
  buildSessionTree,
  formatSessionTree,
} from "../../orchestration/session-list.js";
import { resolveRootLeaseId } from "../../orchestration/root-lease.js";
import { supportsColor } from "../terminal.js";

import { AGENTS_HELP, argvWantsHelp } from "../subcommand-help.js";

export async function runAgentsCommand(
  paths: HungryPaths,
  argv: string[],
): Promise<void> {
  if (argvWantsHelp(argv)) {
    process.stdout.write(AGENTS_HELP);
    return;
  }
  const sub = argv[0];
  if (!sub) {
    throw new Error(
      `Usage: hungry-agents agents <send|post|wait|status|tail|close|vacuum|backends> ...`,
    );
  }
  const store = new FsStateStore(paths);

  if (sub === "send") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        to: { type: "string" },
        body: { type: "string" },
        kind: { type: "string" },
        deliver: { type: "string" },
        "from-lease": { type: "string" },
        "metadata-json": { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const to = values.to;
    const body = values.body;
    if (typeof to !== "string" || typeof body !== "string") {
      throw new Error(`agents send requires --to <lease> --body <text>`);
    }
    const kind =
      typeof values.kind === "string"
        ? (values.kind as MessageKind)
        : undefined;
    if (kind && !MESSAGE_KINDS.includes(kind)) {
      throw new Error(`Invalid --kind (expected ${MESSAGE_KINDS.join(", ")})`);
    }
    const res = await runAgentsSend(store, paths, {
      to_lease_id: to,
      body,
      kind,
      deliver:
        typeof values.deliver === "string" ? values.deliver : undefined,
      from_lease_id:
        typeof values["from-lease"] === "string"
          ? values["from-lease"]
          : undefined,
      metadata_json:
        typeof values["metadata-json"] === "string"
          ? values["metadata-json"]
          : undefined,
    });
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      let line = `Sent ${res.message_id} (root=${res.root_lease_id})`;
      if (res.terminal_deliver) {
        line += res.terminal_deliver.delivered
          ? " [terminal wake ok]"
          : ` [terminal: ${res.terminal_deliver.detail}]`;
      }
      process.stdout.write(line + "\n");
    }
    return;
  }

  if (sub === "post") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        body: { type: "string" },
        kind: { type: "string" },
        outcome: { type: "string" },
        "spawn-id": { type: "string" },
        "from-lease": { type: "string" },
        "metadata-json": { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    if (typeof values.body !== "string") {
      throw new Error(`agents post requires --body <text>`);
    }
    const kind =
      typeof values.kind === "string"
        ? (values.kind as MessageKind)
        : undefined;
    const res = runAgentsPost(store, paths, {
      body: values.body,
      kind,
      outcome:
        typeof values.outcome === "string"
          ? (values.outcome as ResultOutcome)
          : undefined,
      spawn_id:
        typeof values["spawn-id"] === "string"
          ? values["spawn-id"]
          : undefined,
      from_lease_id:
        typeof values["from-lease"] === "string"
          ? values["from-lease"]
          : undefined,
      metadata_json:
        typeof values["metadata-json"] === "string"
          ? values["metadata-json"]
          : undefined,
    });
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      process.stdout.write(
        `Posted ${res.message_id} (root=${res.root_lease_id})\n`,
      );
    }
    return;
  }

  if (sub === "wait") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: { lease: { type: "string" } },
      strict: true,
    });
    const leaseId = values.lease
      ? store.expandLeaseId(values.lease)
      : process.env.HUNGRY_AGENTS_LEASE_ID;
    if (!leaseId) {
      throw new Error("agents wait requires HUNGRY_AGENTS_LEASE_ID or --lease");
    }
    const mail = await watchForChildMail({ leaseId, store, paths });
    process.stdout.write(
      (mail ?? "No child results to wait for, or another wait is already running.") + "\n",
    );
    return;
  }

  if (sub === "status") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        root: { type: "string" },
        all: { type: "boolean", default: false },
        done: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    const rootId =
      typeof values.root === "string"
        ? store.expandLeaseId(values.root)
        : undefined;
    if (values.json) {
      const res = runAgentsStatus(store, paths, {
        root_lease_id: rootId,
        all: values.all === true,
      });
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return;
    }
    // Inside a session, default to its own tree; otherwise show every session.
    const actor = process.env.HUNGRY_AGENTS_LEASE_ID?.trim();
    const scope = values.all
      ? undefined
      : (rootId ?? (actor ? resolveRootLeaseId(store, actor) : undefined));
    const tree = buildSessionTree(store, paths);
    process.stdout.write(
      formatSessionTree(
        scope ? tree.filter((node) => node.lease_id === scope) : tree,
        {
          showDone: values.done || Boolean(scope),
          color: supportsColor(),
          columns: process.stdout.columns,
        },
      ),
    );
    return;
  }

  if (sub === "tail") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        child: { type: "string" },
        lines: { type: "string" },
        root: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    if (typeof values.child !== "string") {
      throw new Error(`agents tail requires --child <lease-id>`);
    }
    const res = runAgentsTail(store, paths, {
      child_lease_id: store.expandLeaseId(values.child),
      lines: values.lines ? Number(values.lines) : undefined,
      root_lease_id:
        typeof values.root === "string" ? values.root : undefined,
    });
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      if (res.path) process.stderr.write(`# ${res.source}: ${res.path}\n`);
      process.stdout.write(res.text + "\n");
    }
    return;
  }

  if (sub === "close") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        child: { type: "string" },
        force: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    if (typeof values.child !== "string") {
      throw new Error(`agents close requires --child <lease-id>`);
    }
    const res = await closeChild(store, paths, {
      child_lease_id: store.expandLeaseId(values.child),
      force: values.force === true,
    });
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      for (const c of res.closed) {
        process.stdout.write(
          `${c.child_lease_id.slice(0, 8)}… ${c.detail}\n`,
        );
      }
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === "backends") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: { json: { type: "boolean", default: false } },
    });
    const list = listTerminalBackends(paths);
    if (values.json) {
      process.stdout.write(JSON.stringify({ backends: list }, null, 2) + "\n");
    } else {
      for (const b of list) {
        process.stdout.write(
          `${b.available ? "[on]" : "[--]"} ${b.id.padEnd(12)} ${b.label}\n`,
        );
      }
    }
    return;
  }

  if (sub === "vacuum") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        root: { type: "string" },
        "older-than-days": { type: "string" },
        "no-compact": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    const res = runAgentsVacuum(paths, {
      root_lease_id:
        typeof values.root === "string" ? values.root : undefined,
      older_than_days: values["older-than-days"]
        ? Number(values["older-than-days"])
        : undefined,
      compact: values["no-compact"] !== true,
    });
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      process.stdout.write(
        `Vacuumed ${res.messages} message(s) and ${res.acks} ack(s) older than ${res.cutoff_ms}.\n`,
      );
    }
    return;
  }

  throw new Error(`Unknown agents subcommand "${sub}"`);
}