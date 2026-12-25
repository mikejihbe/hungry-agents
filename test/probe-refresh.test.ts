import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig } from "../src/config/schema.js";
import { resolveHungryPaths } from "../src/paths.js";
import {
  accountNeedsRoutingProbeRefresh,
  ensureFreshProbesForRouting,
} from "../src/scheduler/probe-refresh.js";
import { probeStampPath } from "../src/scheduler/probe-stamp.js";
import { FsStateStore } from "../src/state/fs-store.js";

describe("accountNeedsRoutingProbeRefresh", () => {
  it("flags included_only accounts with stale ok probes", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-probe-refresh-"));
    const paths = resolveHungryPaths(
      {
        HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
        HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
        HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
      },
      "darwin",
    );
    mkdirSync(paths.stateDir, { recursive: true });
    const store = new FsStateStore(paths);
    const cfg = createEmptyConfig();
    const acct = buildDefaultAccountSpec({
      cli: "claude",
      name: "work",
      includedOnly: true,
      defaults: cfg.defaults,
      paths,
    });
    const now = Date.now();
    const staleMs = (cfg.defaults.max_probe_staleness_sec + 60) * 1000;
    store.recordSnapshot({
      account_id: acct.id,
      window_id: "5h",
      probed_at_ms: now - staleMs,
      utilization: 0.1,
      resets_at_ms: now + 3_600_000,
      status: "ok",
      latency_ms: 10,
    });
    store.recordSnapshot({
      account_id: acct.id,
      window_id: "7d",
      probed_at_ms: now - staleMs,
      utilization: 0.1,
      resets_at_ms: now + 86_400_000,
      status: "ok",
      latency_ms: 10,
    });

    assert.equal(
      accountNeedsRoutingProbeRefresh(acct, cfg.defaults, store, now),
      true,
    );
  });

  it("flags soft-cap accounts with stale probes too", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-probe-refresh-"));
    const paths = resolveHungryPaths(
      {
        HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
        HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
        HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
      },
      "darwin",
    );
    const store = new FsStateStore(paths);
    const cfg = createEmptyConfig();
    const acct = buildDefaultAccountSpec({
      cli: "grok",
      name: "work",
      includedOnly: false,
      defaults: cfg.defaults,
      paths,
    });
    const now = Date.now();
    store.recordSnapshot({
      account_id: acct.id,
      window_id: "7d",
      probed_at_ms: now - 999_999_000,
      utilization: 0.5,
      resets_at_ms: now + 86_400_000,
      status: "ok",
      latency_ms: 10,
    });

    assert.equal(
      accountNeedsRoutingProbeRefresh(acct, cfg.defaults, store, now),
      true,
    );
  });
});

describe("ensureFreshProbesForRouting", () => {
  it("does not ask again within five minutes, even after a failed check", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-probe-gap-"));
    const paths = resolveHungryPaths(
      {
        HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
        HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
        HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
      },
      "darwin",
    );
    const store = new FsStateStore(paths);
    const cfg = createEmptyConfig();
    const acct = buildDefaultAccountSpec({
      cli: "claude",
      name: "work",
      defaults: cfg.defaults,
      paths,
    });
    cfg.accounts.push(acct);
    // No reading at all, as after a check that failed outright.
    writeFileSync(probeStampPath(paths, acct.id), "", "utf8");

    const res = await ensureFreshProbesForRouting(cfg, store, paths, {
      maxAgeSec: 300,
    });
    assert.deepEqual(res, { refreshed: [], failed: [] });
  });
});
