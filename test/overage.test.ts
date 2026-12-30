import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { attributeOverageTurn } from "../src/overage/attribution.js";
import { isOverageSpendState } from "../src/overage/classify.js";
import { loadOverageLedger, recordOverageTurnUsd } from "../src/overage/ledger.js";
import { readUsageFromTranscriptSync } from "../src/overage/transcript.js";
import type { AccountQuotaView } from "../src/scheduler/account-quota-view.js";
import type { WindowEvaluation } from "../src/types.js";
import { sandbox, tempDir, writeJsonLines } from "./helpers.js";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const turn = (id: string, usage: Record<string, number>) => ({
  timestamp: "2026-12-04T12:00:00Z",
  message: { id, model: "claude-opus-5-5", usage },
});

describe("Paid overflow budgeting", () => {
  it("detects overage spend when a window is pinned at 100%", () => {
    const pinned = { window_id: "5h", probed_utilization: 1, effective_utilization: 1, probe_status: "ok" };
    assert.equal(isOverageSpendState([pinned as WindowEvaluation]), true);
  });

  it("records attributed USD once per message id", () => {
    const { paths } = sandbox();
    const record = (usd: number) => recordOverageTurnUsd({ paths, accountId: "claude:work", messageId: "msg-1", usd });
    for (const [usd, recorded] of [[1.25, true], [9, false]] as const) {
      const res = record(usd);
      assert.equal(res.recorded, recorded);
      assert.equal(res.attributed_usd, 1.25);
    }
  });

  it("prices the latest turn for a legacy lease missing billed_message_ids", () => {
    const s = sandbox();
    const account = s.account("claude:work", { max_overage_usd: 10 });
    const legacy = s.lease(account.id, { now_ms: NOW });
    delete (legacy as Partial<typeof legacy>).billed_message_ids;
    s.store.saveLease(legacy);
    const transcriptPath = writeJsonLines(join(s.tmp, "sess.jsonl"), [
      turn("legacy-msg-1", { input_tokens: 100, output_tokens: 50 }),
    ]);
    const attribute = (lease: typeof legacy) =>
      attributeOverageTurn({
        paths: s.paths,
        store: s.store,
        account,
        lease,
        quotaView: { inOverageSpendState: true } as AccountQuotaView,
        transcriptPath,
        nowMs: NOW,
      });

    const first = attribute(legacy);
    assert.equal(first.turn_recorded, true);
    assert.ok(first.attributed_usd > 0);

    // The billed id is on the lease now, so the same turn is not counted twice.
    const saved = s.store.getLease(legacy.lease_id)!;
    assert.deepEqual(saved.billed_message_ids, ["legacy-msg-1"]);
    const again = attribute(saved);
    assert.equal(again.turn_recorded, false);
    assert.equal(again.attributed_usd, first.attributed_usd);
  });

  it("bills every turn written while paying, and none from before", () => {
    const s = sandbox();
    const account = s.account("claude:work", { max_overage_usd: 10 });
    const { lease_id } = s.lease(account.id, { now_ms: NOW });
    const rows = [{ ...turn("older-stint", { input_tokens: 100 }), timestamp: "2026-12-04T11:00:00Z" }];
    const attribute = (paying: boolean, ...ids: string[]) => {
      rows.push(...ids.map((id) => turn(id, { input_tokens: 100 })));
      attributeOverageTurn({
        paths: s.paths,
        store: s.store,
        account,
        lease: s.store.getLease(lease_id)!,
        quotaView: { inOverageSpendState: paying } as AccountQuotaView,
        transcriptPath: writeJsonLines(join(s.tmp, "sess.jsonl"), rows),
        nowMs: NOW,
      });
      return loadOverageLedger(s.paths, account.id, NOW).billed_message_ids;
    };
    assert.deepEqual(attribute(false, "included"), []);
    // One message can span several rows.
    assert.deepEqual(attribute(true, "denied", "denied", "last"), ["denied", "last"]);
  });

  it("selects paid-overflow fallback only after included pools are exhausted", () => {
    const s = sandbox();
    s.account("claude:personal");
    s.account("claude:work", { max_overage_usd: 25 });
    s.quota("claude:work", { "5h": [1, 2], "7d": [0.4, 80] }, { now: NOW });
    s.quota("claude:personal", { "5h": [0.2, 2], "7d": [0.2, 80] }, { now: NOW });
    assert.equal(s.pick({ tier: "medium", nowMs: NOW }).chosen?.account_id, "claude:personal");

    s.quota("claude:personal", { "5h": [0.95, 2], "7d": [0.95, 80] }, { now: NOW });
    const routed = s.pick({ tier: "medium", nowMs: NOW });
    assert.equal(routed.chosen?.account_id, "claude:work");
    assert.equal(routed.used_paid_overage_fallback, true);
  });

  it("parses each turn from a jsonl transcript tail", () => {
    const [, latest] = readUsageFromTranscriptSync(
      writeJsonLines(join(tempDir(), "sess.jsonl"), [
        turn("a", { input_tokens: 100, output_tokens: 50 }),
        turn("b", { input_tokens: 200, output_tokens: 80, cache_read_input_tokens: 1000 }),
      ]),
    );
    assert.equal(latest?.message_id, "b");
    assert.equal(latest?.usage.input, 200);
    assert.equal(latest?.usage.cache_read, 1000);
  });
});
