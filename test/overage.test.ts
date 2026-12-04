import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig } from "../src/config/schema.js";
import { attributeOverageTurn } from "../src/overage/attribution.js";
import { isOverageSpendState } from "../src/overage/classify.js";
import { recordOverageTurnUsd } from "../src/overage/ledger.js";
import { readLatestUsageFromTranscriptSync } from "../src/overage/transcript.js";
import { resolveHungryPaths } from "../src/paths.js";
import { AccountQuotaView } from "../src/scheduler/account-quota-view.js";
import { selectAccount } from "../src/scheduler/engine.js";
import { FsStateStore } from "../src/state/fs-store.js";
import { LeaseRecord, WindowEvaluation } from "../src/types.js";

describe("Paid overflow budgeting", () => {
  it("detects overage spend when a window is pinned at 100%", () => {
    const windows: WindowEvaluation[] = [
      {
        window_id: "5h",
        probed_utilization: 1.0,
        optimistic_delta: 0,
        effective_utilization: 1.0,
        corridor_ceiling: 0.9,
        hard_limit: 0.9,
        target: 0.9,
        resets_at_ms: Date.now() + 3600_000,
        remaining_hours: 1,
        elapsed_fraction: 1,
        probe_age_sec: 10,
        probe_status: "ok",
        eligible: false,
      },
    ];
    assert.equal(isOverageSpendState(windows), true);
  });

  it("records attributed USD once per message id", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ha-ov-"));
    const paths = resolveHungryPaths({ HUNGRY_AGENTS_STATE_DIR: stateDir }, "darwin");
    const first = recordOverageTurnUsd({
      paths,
      accountId: "claude:work",
      messageId: "msg-1",
      usd: 1.25,
    });
    assert.equal(first.recorded, true);
    assert.equal(first.attributed_usd, 1.25);
    const dup = recordOverageTurnUsd({
      paths,
      accountId: "claude:work",
      messageId: "msg-1",
      usd: 9,
    });
    assert.equal(dup.recorded, false);
    assert.equal(dup.attributed_usd, 1.25);
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("prices the latest turn for a legacy lease missing billed_message_ids", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-legacy-lease-"));
    try {
      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
          HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
          HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
        },
        "darwin",
        tmp,
      );
      const cfg = createEmptyConfig();
      const account = buildDefaultAccountSpec({
        cli: "claude",
        name: "work",
        defaults: cfg.defaults,
        paths,
      });
      account.max_overage_usd = 10;

      const store = new FsStateStore(paths);
      const now = Date.parse("2026-12-04T12:00:00Z");

      // A lease persisted before `billed_message_ids` existed, the shape
      // `listAllLeases()` would return for an old on-disk record.
      const legacyLease = {
        lease_id: "legacy-1",
        parent_lease_id: null,
        account_id: account.id,
        cli: "claude",
        tier: "medium",
        model_id: null,
        pid: process.pid,
        host: "test",
        worktree_path: tmp,
        orca_handle: null,
        state: "ACTIVE",
        grace_remaining: 0,
        started_at_ms: now,
        heartbeat_at_ms: now,
        ended_at_ms: null,
        exit_code: null,
        estimated_cached_tokens: 0,
        handoff_path: null,
        handoff_claimed_by: null,
        turns: [],
      } as unknown as LeaseRecord;
      store.saveLease(legacyLease);

      const transcript = join(tmp, "sess.jsonl");
      writeFileSync(
        transcript,
        '{"timestamp":"2026-12-04T12:00:00Z","message":{"id":"legacy-msg-1","model":"claude-opus-5-5","usage":{"input_tokens":100,"output_tokens":50}}}',
      );

      const quotaView = {
        inOverageSpendState: true,
      } as unknown as AccountQuotaView;
      const params = {
        paths,
        store,
        account,
        lease: legacyLease,
        quotaView,
        transcriptPath: transcript,
        nowMs: now,
      };

      const result = attributeOverageTurn(params);
      assert.equal(result.turn_recorded, true);
      assert.ok(result.attributed_usd > 0);

      // The billed id is now persisted, and re-attributing the same turn
      // against the refreshed lease does not double-count.
      const persisted = store.getLease("legacy-1");
      assert.deepEqual(persisted?.billed_message_ids, ["legacy-msg-1"]);
      const again = attributeOverageTurn({
        ...params,
        lease: persisted as LeaseRecord,
      });
      assert.equal(again.turn_recorded, false);
      assert.equal(again.attributed_usd, result.attributed_usd);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("selects paid-overflow fallback only after included pools are exhausted", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-ov-sched-"));
    try {
      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
          HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
          HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
        },
        "darwin",
        tmp,
      );
      const cfg = createEmptyConfig();
      const personal = buildDefaultAccountSpec({
        cli: "claude",
        name: "personal",
        defaults: cfg.defaults,
        paths,
      });
      const work = buildDefaultAccountSpec({
        cli: "claude",
        name: "work",
        defaults: cfg.defaults,
        paths,
      });
      work.max_overage_usd = 25;
      cfg.accounts.push(personal, work);

      const store = new FsStateStore(paths);
      const now = Date.parse("2026-12-04T12:00:00Z");

      store.recordAccountQuotes("claude:personal", [
        {
          account_id: "claude:personal",
          window_id: "5h",
          probed_at_ms: now,
          utilization: 0.95,
          resets_at_ms: now + 2 * 3600_000,
          status: "ok",
          latency_ms: 1,
        },
        {
          account_id: "claude:personal",
          window_id: "7d",
          probed_at_ms: now,
          utilization: 0.95,
          resets_at_ms: now + 80 * 3600_000,
          status: "ok",
          latency_ms: 1,
        },
      ]);
      store.recordAccountQuotes("claude:work", [
        {
          account_id: "claude:work",
          window_id: "5h",
          probed_at_ms: now,
          utilization: 1.0,
          resets_at_ms: now + 2 * 3600_000,
          status: "ok",
          latency_ms: 1,
        },
        {
          account_id: "claude:work",
          window_id: "7d",
          probed_at_ms: now,
          utilization: 0.4,
          resets_at_ms: now + 80 * 3600_000,
          status: "ok",
          latency_ms: 1,
        },
      ]);

      const routed = selectAccount(cfg, store, { tier: "medium", nowMs: now });
      assert.equal(routed.chosen?.account_id, "claude:work");
      assert.equal(routed.used_paid_overage_fallback, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses latest usage from jsonl transcript tail", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-tx-"));
    const file = join(tmp, "sess.jsonl");
    writeFileSync(
      file,
      [
        '{"timestamp":"2026-12-04T12:00:00Z","message":{"id":"a","model":"claude-opus-5-5","usage":{"input_tokens":100,"output_tokens":50}}}',
        '{"timestamp":"2026-12-04T12:01:00Z","message":{"id":"b","model":"claude-opus-5-5","usage":{"input_tokens":200,"output_tokens":80,"cache_read_input_tokens":1000}}}',
      ].join("\n"),
    );
    const turn = readLatestUsageFromTranscriptSync(file);
    assert.equal(turn?.message_id, "b");
    assert.equal(turn?.usage.input, 200);
    assert.equal(turn?.usage.cache_read, 1000);
    rmSync(tmp, { recursive: true, force: true });
  });
});