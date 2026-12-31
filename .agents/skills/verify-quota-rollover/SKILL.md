---
name: verify-quota-rollover
description: >-
  Formally verify Hungry Agents quota rollover, file-lock mutual exclusion, paid-overflow
  accounting, and mail delivery with parent wake-up (CeilingGate, RolloverContinuity, StateNoticeDelivery, LockMutualExclusion,
  PaidOverageAccounting, ResultDeliveredOnce, NoSleepOnUnread, ConcurrentReaders, MailBacklog), and file replacement as Windows does it, and how sessions exit, close and resume (verify-exit.mjs). Use when editing src/scheduler/rollover-*, src/scheduler/engine.ts,
  src/hooks/managed-pipeline.ts, src/hooks/adapters.ts, src/hooks/opencode-plugin.ts,
  src/handoff/fallback.ts, src/session/rotation.ts, src/session/launch-request.ts, src/launch/session-entry.ts, src/orchestration/close.ts, src/state/processes.ts,
  src/files.ts, src/state/file-lock.ts, src/state/fs-store.ts, src/overage/*, src/hooks/mail-watch.ts, src/hooks/hook-entry.ts,
  src/hooks/normalize.ts, src/orchestration/hook-drain.ts or src/orchestration/db.ts, or when debugging
  lost or repeated child results, parents that never wake, dropped handoffs, premature session exits, sessions that never exit or run twice, lock races, lost quota/lease writes, or overage spend leaks.
---

# Verify Quota Rollover, File Locks & Paid Accounting

Formally checks quota rollover, filesystem lock mutual exclusion, and paid-overflow ledger accounting against live `src/` TypeScript code:

1. **In-memory & temp `esbuild` compilation** of live `src/` (checks uncommitted edits directly without modifying `dist/`).
2. **Breadth-first explicit-state model check (BFS)** across all reachable hook, handoff, child-report, supervisor-watch, and harness-exit orderings, reporting the shortest counterexample per broken rule.
3. **Deterministic 2-worker `SharedArrayBuffer` syscall schedules** stepping two real OS worker threads across `node:fs` boundaries (`openSync`, `statSync`, `rmSync`, `readFileSync`, `writeFileSync`, `renameSync`) in `files.ts`, `file-lock.ts`, `fs-store.ts`, `ledger.ts`, and `attribution.ts`.
4. **`fast-check` input properties** over multi-window utilization vectors, paid-overflow dollar caps, monthly ledger resets, pricing math, grace budgets, and wrap-up shell filters.
5. **End-to-end replay** against unmodified entrypoints (`session.mjs`, `hook.mjs`, `cli.mjs`, `opencode-plugin.mjs`) and real worker threads in an isolated `os.tmpdir()` sandbox.

## Coverage & sync commit

- **Sync commit:** `4b5f1c22a5277812351a521da61e32e16b6508e8`

| File | Covered functions / logic | Rule(s) |
| --- | --- | --- |
| `src/scheduler/rollover-policy.ts` | `computeWindowThresholds`, `computeOverageDollarThresholds`, `isQuotaSpent`, `resolveLeaseStateTransition`, `decidePreToolUseVerdict`, `wrapUpShellObjection`, `buildPostHookNotice` | `CeilingGate`, `StateNoticeDelivery` |
| `src/scheduler/rollover-engine.ts` | `evaluateHookEvent` (`judgeManagedEvent` optimistic burn, overage attribution trigger, state settlement, `turn_ended_at_ms`) | `CeilingGate`, `RolloverContinuity`, `StateNoticeDelivery`, `PaidOverageAccounting` |
| `src/hooks/managed-pipeline.ts` | `runManagedHookPipeline`, `atStop`, `handoffNudge`, `onlyOnStateChange`, `takeNews` | `RolloverContinuity`, `StateNoticeDelivery`, `ResultDeliveredOnce` |
| `src/hooks/mail-watch.ts` | `watchForChildMail`, `stopWakeDirective`, `awaitedChildren`, `isDone`, `claimWatch` | `ResultDeliveredOnce`, `NoSleepOnUnread`, `ConcurrentReaders`, `MailBacklog` |
| `src/hooks/hook-entry.ts` | `watchMail`, `holdTurnOpen` (copied in `World`, run for real in replays) | `ResultDeliveredOnce`, `NoSleepOnUnread` |
| `src/hooks/normalize.ts` | `parseStdinHookPayload`, `parseOpenCodeHookPayload` (`inSubagent`, `stopContinued`) | `ResultDeliveredOnce`, `NoSleepOnUnread` |
| `src/orchestration/hook-drain.ts` | `drainAgentsForHook`, `agentsContextBlock` | `ResultDeliveredOnce`, `ConcurrentReaders` |
| `src/orchestration/db.ts` | `takeUnread`, `listPendingForHook`, `listSpawnsForParent`, `hasCurrentResult` | `ResultDeliveredOnce`, `NoSleepOnUnread`, `ConcurrentReaders`, `MailBacklog` |
| `src/hooks/adapters.ts` | `renderHookOutcome` across `claude`, `agy`, `grok`, `opencode`, `codex` | `CeilingGate`, `StateNoticeDelivery` |
| `src/hooks/opencode-plugin.ts` | `setup` (`execute.before`, `execute.after`, `context`, `experimental.idle`) | `StateNoticeDelivery` |
| `src/handoff/fallback.ts` | `writeExplicitHandoff`, `ensureFallbackHandoffOnExit` | `RolloverContinuity` |
| `src/session/rotation.ts` | `hasFreshHandoff`, `isHandedOff`, `isRotationDue`, `hasReported`, `hasWorkLeft`, `isMoving`, `leaveAccount`, `moveLease`, `reopenLease` | `CeilingGate`, `RolloverContinuity`, `LockMutualExclusion`, `ResultDeliveredOnce`, `NoSleepOnUnread` |
| `src/session/launch-request.ts` | `readSessionTask` | `RolloverContinuity` |
| `src/launch/session-entry.ts` | `hasMoreToDo`, `runHarness` watch interval (`SETTLE_MS` / `IDLE_MS`), `runSession` rollover loop | `RolloverContinuity` |
| `src/orchestration/close.ts` | `isRunning`, as `reopenLease` uses it | `LockMutualExclusion` |
| `src/state/processes.ts` | `liveProcess`, `startOf`, as `reopenLease` uses them | `LockMutualExclusion` |
| `src/files.ts` | `writeFileAtomic`, `replaceFile`, `removeFile`, `whileHeld` | `LockMutualExclusion`, `PaidOverageAccounting` |
| `src/state/file-lock.ts` | `underLock`, `take`, `release`, `clearStale` (`LOCK_STALE_MS` reclamation) | `LockMutualExclusion` |
| `src/state/fs-store.ts` | `atomicWriteJson`, `updateQuotaFile`, `recordAccountRateLimit`, `updateLease`, `recordOptimisticTurnOnLease` | `LockMutualExclusion` |
| `src/overage/account.ts` | `accountMaxOverageUsd` | `PaidOverageAccounting` |
| `src/overage/classify.ts` | `isOverageSpendState` | `PaidOverageAccounting` |
| `src/overage/transcript.ts` | `readUsageFromTranscriptSync` | `PaidOverageAccounting` |
| `src/overage/ledger.ts` | `loadOverageLedger`, `recordOverageTurnUsd` | `PaidOverageAccounting` |
| `src/overage/attribution.ts` | `attributeOverageTurn` | `PaidOverageAccounting` |
| `src/scheduler/engine.ts` | `selectAccount` (`evaluatePaid` cap & fallback eligibility) | `PaidOverageAccounting` |

Check whether your change or recent commits touched verified code:

```bash
git diff f6f915061c03429c655547b49c15efe99a9157ba -- \
  src/scheduler/rollover-policy.ts \
  src/scheduler/rollover-engine.ts \
  src/scheduler/engine.ts \
  src/hooks/managed-pipeline.ts \
  src/hooks/adapters.ts \
  src/hooks/opencode-plugin.ts \
  src/hooks/mail-watch.ts \
  src/hooks/hook-entry.ts \
  src/hooks/normalize.ts \
  src/orchestration/hook-drain.ts \
  src/orchestration/db.ts \
  src/handoff/fallback.ts \
  src/session/rotation.ts \
  src/session/launch-request.ts \
  src/launch/session-entry.ts \
  src/orchestration/close.ts \
  src/state/processes.ts \
  src/files.ts \
  src/state/file-lock.ts \
  src/state/fs-store.ts \
  src/overage/
```

## Run the check

```bash
node --disable-warning=ExperimentalWarning .agents/skills/verify-quota-rollover/scripts/verify-rollover.mjs
```

Useful flags:

- `--rule <CeilingGate|RolloverContinuity|StateNoticeDelivery|LockMutualExclusion|PaidOverageAccounting>` — run one rule while iterating.
- `--json` — emit structured counts, bounds, and counterexample steps.
- `--runs <n> --seed <n>` — adjust `fast-check` sample count or seed (default `300` runs, seed `424242`).

Exit codes: `0` when all checked rules hold, `1` when a rule fails with a counterexample, `2` on invalid flags or structural drift in `src/launch/session-entry.ts`. The script strips `HUNGRY_AGENTS_*` and `REX_*` from its own environment and writes only inside `os.tmpdir()`.

## Verified rules

All five pass at the sync commit.

1. **`CeilingGate`**
   - **Property:** Once a session reaches `WRAPPING_UP` or `ROLLING_OVER`, non-wrap-up tools are always denied, quota state never steps backward within an account stint, and after `wrap_up_grace_calls` wrap-up tools (or at `hard_abort_watermark`) every tool call is denied.
   - **Harm:** An agent at or past its 90% rollover ceiling keeps running arbitrary commands and burns into paid overage or hard provider rate limits instead of wrapping up.
2. **`RolloverContinuity`**
   - **Property:** An unfinished session whose harness exits after `WRAPPING_UP`, `ROLLING_OVER`, `move_requested`, or a `DRAINING` handoff always rotates to another account (or exits `EXIT_QUOTA_ROLLOVER = 75` when none can run it), never exiting `0` as completed; a child with a current result and no move request never rotates.
   - **Harm:** Unattended `hungry-agents dispatch` runs and headless child sessions silently exit `0` (`ok: true`) mid-task after obeying the 85% drain prompt to write a handoff and end their turn, abandoning unfinished work while reporting success.
3. **`StateNoticeDelivery`**
   - **Property:** A lease's `notified_state` marks a quota warning state (`DRAINING`, `WRAPPING_UP`, or `ROLLING_OVER`) only when a hook event actually delivers or queues that state's notice to the harness model.
   - **Harm:** When a session crosses a quota threshold on an event whose harness drops notices, `notified_state` suppresses the warning on the next turn so the model never learns why its tools are restricted.
4. **`LockMutualExclusion`**
   - **Property:** At most one live writer executes inside `underLock(path, action)` at any moment—including when concurrent waiters reclaim an abandoned stale `.lock` file—and concurrent `updateLease` and `updateQuotaFile` calls never drop a committed write. Of two concurrent `reopenLease` calls on one stopped lease, exactly one wins: the other is refused because the session is running again.
   - **Harm:** Two waiting hooks or sessions that reclaim the same stale `.lock` file unlink each other's freshly acquired lock and enter the critical section together, silently overwriting committed quota readings, 429 backoff counts, or lease updates. Two resumes that both win run one session in two processes, which work in the same tree and answer the same parent.
5. **`PaidOverageAccounting`**
   - **Property:** Every completed transcript message while an account with `max_overage_usd` is in overage-spend state is billed once and never dropped—across multi-message turns and concurrent sessions on the same account—and once attributed spend reaches `max_overage_usd`, `selectAccount` stops routing paid fallback and `evaluateHookEvent` transitions the lease to `ROLLING_OVER`.
   - **Harm:** Skipped non-final transcript messages or unlocked concurrent `recordOverageTurnUsd` writes permanently drop paid API spend from `overage/<account>.json`, letting unattended sessions spend money past `--max-overage`.

## Session exit, close and resume

```bash
node --disable-warning=ExperimentalWarning .agents/skills/verify-quota-rollover/scripts/verify-exit.mjs
```

It takes `--rule <name>` and `--json`, uses the same exit codes, and runs in under a minute. Run it after changing `src/orchestration/close.ts`, `src/launch/session-entry.ts`, `src/session/rotation.ts`, `src/state/processes.ts`, or `reapDeadLeases` and `updateLease` in `src/state/fs-store.ts`.

| Rule | Property |
| --- | --- |
| `FinishedSessionExits` | A child that has reported, and a root that said it is done (`hungry-agents handoff --done`), are never moved or left waiting for quota. Closing a finished child ends it. |
| `CloseReportsStop` | `close` reports `stopped: true` exactly when neither `session.mjs` nor its harness is still running. It may say it cannot tell only when `ps` is unusable and one of the session's pids is in use. |
| `CloseSparesOthers` | `close` never signals a process that was later given the session's pid. |
| `OneProcessPerSession` | A resume is refused while any process of that session is still running, and otherwise only when `ps` is unusable and one of the session's pids is in use. Its lease never says `EXITED` while it runs. |

All four pass since issue #87 was fixed. Each finding names the faults it needs, in brackets. The cases in `CONTRASTS` are replayed on real code even when the model finds nothing, and fail their rule if real code breaks it.

A root that finished and one that ran out of quota before writing a handoff leave the same lease, except for the `finished` mark that `handoff --done` sets. A root that finishes without saying so still moves, as `RolloverContinuity` requires.

- **Bounds:** event sequences to depth 5, with up to 3 processes per session; one lease and two workers with up to 2 preemptions, for resume against resume, `reapDeadLeases` and `closeChild`; every harness, mode, role and lease state for the exit decision.
- **Modelled, not run:** in the lifecycle search, the process table, `ps`, signals and the host name; `session.mjs` itself, taken to pass on one SIGTERM and exit with its harness. The model answers as macOS does, so `/proc` on Linux is covered only by replays run there. Replays use the real ones, except that a reused pid and an old host name are written into the lease. Replays need a POSIX system.
- **Not covered:** a pid reused between the check and the signal inside `closeOne`, children started while a forced close is under way, hooks that write a lease after it is closed, a second machine that shares the state folder, Rex windows, and Windows.

## Waiting for quota

`scripts/verify-waiting.mjs` checks `waitForAccount` in `src/scheduler/recovery.ts` by running the real `moveSession` and `waitForAccount` on a fake clock against a fake provider on 127.0.0.1. It replays each wake failure on an unmodified `dist/session.mjs`. `npm run verify` runs it after the rollover check; run it alone when editing `recovery.ts` or how `session-entry.ts` and `dispatch.ts` route during a wait.

- **`WakesWhenFree`:** a waiting session takes an account within 11 minutes of it becoming usable, and does not give up while one will become usable without anyone acting.
- **`NeverPicksHeld`:** it never takes an account it left less than 15 minutes ago.
- **`NeverBusyLoops`:** looks are at least 30s apart unless a hold ends between them, and one provider is asked at most every 10 minutes and never during its cooldown.

Flags are `--rule`, `--family`, `--runs`, `--seed`, `--bound-minutes`, `--no-replay` and `--json` (`--help` explains them). `dispatch`'s own config reload is not covered.

## Scope, bounds, and exclusions

- **Bounds checked:** All 5 required harnesses (`claude`, `agy`, `grok`, `opencode`, `codex`); `interactive` and `headless` modes; `root` and `child` roles (`none -> current -> stale` result lifecycle); `wrap_up_grace_calls = 2`; `2` account stints; `4` quota bands (`40%`, `86%`, `91%`, `95%`), optimistic `Stop` boundary crossing (`89.6% -> 90.1%`), and one mid-stint window reset back to `40%`; `2` concurrent OS worker threads across deterministic `node:fs` syscall schedules; `300` `fast-check` runs per continuous property.
- **Not covered by `verify-rollover.mjs`:** files that Windows refuses to open, replace or delete (`verify-replace.mjs`, below), and whether real installed CLI binaries load our hook configs (`npm run test:smoke:matrix`).

## File replacement on Windows

`scripts/verify-replace.mjs` checks what happens when another process holds a file and Windows refuses to open, replace or delete it. `npm run verify` runs it after `verify-rollover.mjs`; it needs no Windows machine.

```bash
node --disable-warning=ExperimentalWarning .agents/skills/verify-quota-rollover/scripts/verify-replace.mjs [--rule <name>] [--json]
```

It bundles live `src/` with `node:fs` behind a simulated machine, which refuses chosen calls and keeps a fake clock. It refuses each filesystem call of a store write in turn, alone and beside a rename that never succeeds, and lets a second writer cut in at each retry. It also covers the callers that swallow a failed write, and the shared files that need a lock or an atomic replacement. Each kind of violation is replayed on an unmodified build in processes of its own.

- `--help` lists the eight rules with `--rule`. The exit codes are the ones above.
- Notices, hook times and session exits are compared with a clean run. If that run fails, the script exits `2` and checks nothing.
- Each finding names what it assumes of Windows (`ASSUMPTIONS` in the script). Findings that assume `none` happen on any platform.
- The retry, stale-lock and lock-wait times in `src/files.ts` and `src/state/file-lock.ts` depend on each other and on the hook timeout in `src/launch/harness-artifacts.ts`. `RetryFitsLockAndHook` checks that they still fit, so run it after changing any of them.

## Mail delivery and parent wake-up

`npm run verify` also runs `scripts/verify-mail.mjs`, which takes about a minute. It plays orderings of parent, child, watcher, rotation and resume events through the real hook pipeline, watcher and mail store, on all five harnesses, and replays each counterexample through real `hook.mjs`, `cli.mjs` and `session.mjs` processes.

- **`ResultDeliveredOnce`:** a result marked as read was given once to the parent's own model, which then got to act on it.
- **`NoSleepOnUnread`:** a parent never goes idle with an unread result that nothing will wake it for.
- **`ConcurrentReaders`:** two hooks or watchers, stepped across every SQL statement and claim-file call, never both deliver a result, and leave one watcher running.
- **`MailBacklog`:** whatever notes are waiting, each result and question still gets through once.

Iterate with `--rule <Rule>` or `--harness <harness>`, and play one ordering with `--steps result,stop,result --harness agy`. `World` models only the harness around our code. It assumes that agy and grok run `agents wait` when told to, and start it again after each report it brings. Its children never move, resume or have children of their own; `test/mail-watch.test.ts` covers those. When `holdTurnOpen` or the name of the claim file changes, update its copy in the script.

## Judging a failure: real bug vs. modeling error

1. **Read the `Replay:` verdict first.** Every rule replays its counterexample on unmodified compiled entrypoints or real OS worker threads (`CONFIRMED ON REAL PROCESS`, `CONFIRMED ON REAL PLUGIN`, `CONFIRMED ON REAL WORKER THREADS`, or `CONFIRMED ON REAL CODE`).
2. **Walk the numbered steps against `src/`.** Each step names one real hook event, `FsStateStore` call, or `node:fs` syscall (`openSync`, `statSync`, `rmSync`, `readFileSync`, `writeFileSync`, `renameSync`). Open the covered file and verify every step is reachable in production.
3. **Never weaken a rule to turn a real finding green.** Fix `scripts/verify-rollover.mjs` only when a step in the trace cannot happen in real execution; otherwise report or fix the product bug.

## Updating the verification and sync commit

1. **Code refactored with the same promise:** Keep `compileLiveRepo` imports and worker tasks in `.agents/skills/verify-quota-rollover/scripts/verify-rollover.mjs` pointing at the real functions in `src/`. Every module that performs locked or ledger `node:fs` I/O must match `gatedFsPlugin`'s `onResolve` filter; without a gate its schedule runs one worker after the other and checks nothing. Pause with `pauseBefore`, which reports that as drift (exit `2`).
2. **Product promise changed on purpose:** Update `RULE_DOCS` and the corresponding assertion only when commit messages, docs, or tests explicitly change the contract.
3. **Prove the check can still fail:** Temporarily introduce a one-line break in `src/` against each rule you touched, run `--rule <RuleName>` to confirm it turns `FAIL`, then revert the scratch break.
4. **Advance the sync commit last:** Move `Sync commit:` forward and update baseline notes **only after** confirming `scripts/verify-rollover.mjs` describes every covered file at the new commit and `npx eslint .agents/skills/verify-quota-rollover/scripts/verify-rollover.mjs` passes.
