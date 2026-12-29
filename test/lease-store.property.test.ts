/** Properties of the lease store, checked against a model of it and against real concurrent writers. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test as nodeTest } from "node:test";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import * as fc from "fast-check";
import { leaveAccount } from "../src/session/rotation.js";
import { FsStateStore } from "../src/state/fs-store.js";
import type { LeaseRecord } from "../src/types.js";
import { HOUR, sandbox } from "./helpers.js";

type Paths = FsStateStore["paths"];

/** What one session does to its own lease, and to the handoff it takes over. */
type SessionStep = { do: "turn"; tokens: number } | { do: "claim" | "leave" | "release" | "throttle" };
interface Session {
  paths: Paths;
  leaseId: string;
  handoffFrom: string;
  steps: SessionStep[];
}

function runSession({ paths, leaseId, handoffFrom, steps }: Session): void {
  const store = new FsStateStore(paths);
  for (const step of steps) {
    if (step.do === "turn") {
      store.recordOptimisticTurnOnLease({ lease_id: leaseId, window_ids: ["5h"], delta_utilization: 0.01, est_tokens: step.tokens });
    } else if (step.do === "claim") store.claimLeaseHandoff(handoffFrom, leaseId);
    else if (step.do === "leave") leaveAccount(store, leaseId);
    else if (step.do === "throttle") store.recordAccountRateLimit("claude:a");
    else store.updateLease(leaseId, (l) => (l.state = "EXITED"));
  }
}

// This file is also the program its worker threads run, and they have no tests of their own.
parentPort?.on("message", (session: Session) => {
  let problem: string | null = null;
  try {
    runSession(session);
  } catch (err) {
    problem = String(err);
  }
  parentPort!.postMessage(problem);
});
const test: typeof nodeTest = isMainThread ? nodeTest : ((() => {}) as unknown as typeof nodeTest);

/** Makes empty stores, which are much cheaper than a sandbox for each run. */
function stores(): () => FsStateStore {
  const { paths, tmp } = sandbox();
  let run = 0;
  return () => {
    const dir = join(tmp, `run-${run++}`);
    return new FsStateStore({ ...paths, leasesDir: join(dir, "leases"), handoffsDir: join(dir, "handoffs"), quotasDir: join(dir, "quotas") });
  };
}
const newLease = (store: FsStateStore, more: Partial<Parameters<FsStateStore["createLease"]>[0]> = {}) =>
  store.createLease({
    account_id: "claude:a",
    cli: "claude",
    tier: "medium",
    pid: 1,
    worktree_path: "/repo",
    grace_remaining: 4,
    ...more,
  });

const ACCOUNTS = ["claude:a", "claude:b", "grok:a"];
/** Picks a lease by its age, wrapping round. */
const which = fc.nat({ max: 5 });
const step = fc.oneof(
  { weight: 3, arbitrary: fc.record({ do: fc.constant("create" as const), account: fc.constantFrom(...ACCOUNTS), pid: fc.integer({ min: 1, max: 4 }) }) },
  fc.record({ do: fc.constant("release" as const), which }),
  fc.record({ do: fc.constant("leave" as const), which }),
  fc.record({ do: fc.constant("turn" as const), which, tokens: fc.nat({ max: 9_000 }) }),
  fc.record({ do: fc.constant("handoff" as const), which }),
  fc.record({ do: fc.constant("claim" as const), which, by: which }),
  fc.record({ do: fc.constant("reap" as const), alive: fc.subarray([1, 2, 3, 4]), daysLater: fc.integer({ min: 0, max: 9 }) }),
);

test("any sequence of claims and releases leaves the store as a plain map would be", async () => {
  const emptyStore = stores();
  await fc.assert(
    fc.property(fc.array(step, { maxLength: 25 }), (steps) => {
      const store = emptyStore();
      let now = 1_000 * HOUR;
      const model = new Map<string, LeaseRecord>();
      const pick = (n: number) => [...model.values()][n % model.size];
      for (const op of steps) {
        now += 1_000;
        if (op.do === "create") {
          const lease = newLease(store, { account_id: op.account, pid: op.pid, now_ms: now });
          model.set(lease.lease_id, structuredClone(lease));
        } else if (op.do === "reap") {
          now += op.daysLater * 24 * HOUR;
          const dead = [...model.values()].filter((l) => l.state !== "EXITED" && !op.alive.includes(l.pid));
          const old = [...model.values()].filter((l) => l.state === "EXITED" && now - l.ended_at_ms! > 7 * 24 * HOUR);
          for (const l of dead) Object.assign(l, { state: "EXITED", ended_at_ms: now, exit_code: -1 });
          for (const l of old) model.delete(l.lease_id);
          assert.equal(store.reapDeadLeases(now, undefined, (pid) => op.alive.includes(pid)), dead.length);
        } else {
          const lease = pick(op.which);
          if (!lease) continue;
          const id = lease.lease_id;
          if (op.do === "release") {
            const ended = { state: "EXITED" as const, ended_at_ms: now, exit_code: 0 };
            Object.assign(lease, ended);
            store.updateLease(id, (l) => Object.assign(l, ended));
          } else if (op.do === "leave") {
            lease.between_accounts = true;
            lease.left_accounts = leaveAccount(store, id)!.left_accounts!;
          } else if (op.do === "turn") {
            const turn = { at_ms: now, delta_utilization: 0.01, window_ids: ["5h"], est_tokens: op.tokens };
            lease.turns.push(turn);
            lease.heartbeat_at_ms = now;
            lease.estimated_cached_tokens += op.tokens;
            store.recordOptimisticTurnOnLease({ lease_id: id, window_ids: ["5h"], delta_utilization: 0.01, est_tokens: op.tokens, now_ms: now });
          } else if (op.do === "handoff") {
            lease.handoff_path = store.handoffFilePath(id);
            writeFileSync(lease.handoff_path, "left to do");
            store.updateLease(id, (l) => (l.handoff_path = store.handoffFilePath(id)));
          } else {
            // A second claim has its own test below.
            if (lease.handoff_claimed_by !== null) continue;
            lease.handoff_claimed_by = pick(op.by)!.lease_id;
            store.claimLeaseHandoff(id, lease.handoff_claimed_by);
          }
        }

        const all = [...model.values()];
        const ids = (leases: LeaseRecord[]) => leases.map((l) => l.lease_id).sort();
        assert.deepEqual(new Map(store.listAllLeases().map((l) => [l.lease_id, l])), model);
        for (const account of ACCOUNTS) {
          const holding = all.filter((l) => l.account_id === account && l.state !== "EXITED" && !l.between_accounts);
          assert.deepEqual(ids(store.getActiveLeases(account)), ids(holding));
        }
        const waiting = all.filter((l) => l.handoff_path && !l.handoff_claimed_by);
        assert.deepEqual(ids(store.listUnclaimedHandoffs()), ids(waiting));
      }
    }),
    {
      numRuns: 60,
      examples: [
        [[{ do: "create", account: "claude:a", pid: 1 }, { do: "leave", which: 0 }]],
        [[{ do: "create", account: "claude:a", pid: 1 }, { do: "claim", which: 0, by: 0 }]],
        [[{ do: "create", account: "claude:a", pid: 1 }, { do: "release", which: 0 }, { do: "reap", alive: [], daysLater: 7 }]],
      ],
    },
  );
});

test("a lease prefix finds its one lease, and an ambiguous one is refused", async () => {
  const emptyStore = stores();
  const id = (maxLength: number) => fc.string({ unit: fc.constantFrom("a", "b", "-"), minLength: 1, maxLength });
  await fc.assert(
    fc.property(fc.uniqueArray(id(4), { maxLength: 6 }), id(2), (ids, ref) => {
      const store = emptyStore();
      for (const lease_id of ids) newLease(store, { lease_id });
      const hits = ids.includes(ref) ? [ref] : ids.filter((known) => known.startsWith(ref));
      if (hits.length > 1) assert.throws(() => store.expandLeaseId(ref), /matches \d+ leases/);
      else assert.equal(store.expandLeaseId(ref), hits[0] ?? ref);
    }),
    { examples: [[["aa", "ab"], "a"], [["-a", "-b"], "-"]] },
  );
});

test("sessions running at once keep every write, and a reader never sees half a lease", async () => {
  const emptyStore = stores();
  const workers = isMainThread ? Array.from({ length: 4 }, () => new Worker(new URL(import.meta.url))) : [];
  after(() => Promise.all(workers.map((w) => w.terminate())));
  const sessionStep: fc.Arbitrary<SessionStep> = fc.oneof(
    { weight: 4, arbitrary: fc.record({ do: fc.constant("turn" as const), tokens: fc.integer({ min: 1, max: 9_000 }) }) },
    fc.record({ do: fc.constantFrom("claim" as const, "leave" as const, "release" as const, "throttle" as const) }),
  );
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.array(sessionStep, { minLength: 10, maxLength: 40 }), { minLength: 4, maxLength: 4 }),
      async (scripts) => {
        const store = emptyStore();
        const sessions = scripts.map((steps): Session => ({
          paths: store.paths,
          leaseId: newLease(store).lease_id,
          handoffFrom: newLease(store).lease_id,
          steps,
        }));
        let running = workers.length;
        const ended = Promise.all(
          workers.map(async (worker, i) => {
            worker.postMessage(sessions[i]);
            const [problem] = (await once(worker, "message")) as [string | null];
            running--;
            return problem;
          }),
        );
        // Checked only once every worker is idle, so that a failing run cannot disturb the next one.
        const seen = new Set<number>();
        while (running > 0) {
          seen.add(store.listAllLeases().length);
          await new Promise(setImmediate);
        }
        assert.deepEqual(await ended, workers.map(() => null));
        assert.deepEqual([...seen], [2 * workers.length]);

        const throttled = scripts.flat().filter((step) => step.do === "throttle").length;
        assert.equal(store.getAccountQuotaFile("claude:a")?.rate_limit?.consecutive_429s ?? 0, throttled);

        for (const { leaseId, handoffFrom, steps } of sessions) {
          const lease = store.getLease(leaseId)!;
          const did = (name: SessionStep["do"]) => steps.some((step) => step.do === name);
          assert.deepEqual(
            lease.turns.map((t) => t.est_tokens),
            steps.flatMap((step) => (step.do === "turn" ? [step.tokens] : [])),
          );
          assert.equal(lease.state === "EXITED", did("release"));
          assert.equal(lease.between_accounts === true, did("leave"));
          assert.equal(store.getLease(handoffFrom)!.handoff_claimed_by, did("claim") ? leaseId : null);
        }
      },
    ),
    {
      numRuns: 20,
      examples: [
        [Array.from({ length: 4 }, () => new Array<SessionStep>(10).fill({ do: "turn", tokens: 1 }))],
        // Sessions on one account told to slow down together, which all write its quota file.
        [Array.from({ length: 4 }, () => new Array<SessionStep>(40).fill({ do: "throttle" }))],
      ],
    },
  );
});

test("two processes updating one lease both keep their write", () => {
  const emptyStore = stores();
  const store = emptyStore();
  const { lease_id } = newLease(store);
  const turn = () => store.recordOptimisticTurnOnLease({ lease_id, window_ids: ["5h"], delta_utilization: 0.01 });
  // The hook of a parallel tool call records its turn between our read and our write, once.
  let recorded = false;
  store.updateLease(lease_id, (lease) => {
    if (!recorded) turn();
    recorded = true;
    lease.move_requested = true;
  });
  const lease = store.getLease(lease_id)!;
  assert.deepEqual([lease.turns.length, lease.move_requested], [1, true]);
});

test("a handoff that one session took cannot be claimed by another", () => {
  const emptyStore = stores();
  const store = emptyStore();
  const [from, first, second] = [newLease(store), newLease(store), newLease(store)].map((l) => l.lease_id);
  store.claimLeaseHandoff(from!, first!);
  store.claimLeaseHandoff(from!, second!);
  assert.equal(store.getLease(from!)!.handoff_claimed_by, first);
});

test("a lock left by a process that died does not stop updates", () => {
  const emptyStore = stores();
  const store = emptyStore();
  const { lease_id } = newLease(store);
  const lock = join(store.paths.leasesDir, `${lease_id}.json.lock`);
  writeFileSync(lock, "");
  utimesSync(lock, 0, 0);
  store.updateLease(lease_id, (lease) => (lease.move_requested = true));
  assert.deepEqual([store.getLease(lease_id)!.move_requested, existsSync(lock)], [true, false]);
});

test("a handoff whose session has ended can be taken up again", () => {
  const emptyStore = stores();
  const store = emptyStore();
  const [from, first, second] = [newLease(store), newLease(store), newLease(store)].map((l) => l.lease_id);
  store.claimLeaseHandoff(from!, first!);
  store.updateLease(first!, (l) => (l.state = "EXITED"));
  store.claimLeaseHandoff(from!, second!);
  assert.equal(store.getLease(from!)!.handoff_claimed_by, second);
});
