import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

interface AccountRow {
  id: string;
  included_only: boolean;
  max_overage_usd: number | null;
}

describe("login --max-overage implies overage mode", () => {
  it("sets the paid-overflow budget at login and keeps account set consistent", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-login-max-overage-"));
    try {
      const env = {
        ...process.env,
        HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
        HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
        HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
      };
      const cliMjs = resolve("dist/cli.mjs");
      const runCli = (...cliArgs: string[]) =>
        spawnSync(process.execPath, [cliMjs, ...cliArgs], {
          encoding: "utf8",
          env,
        });

      const account = (id: string): AccountRow => {
        const run = runCli("config", "show");
        assert.equal(run.status, 0, run.stderr);
        const parsed = JSON.parse(run.stdout) as {
          config: { accounts: AccountRow[] };
        };
        const found = parsed.config.accounts.find((a) => a.id === id);
        assert.ok(found, `account ${id} not found in config`);
        return found;
      };

      // Positive budget: paid-overflow cap on, allow-overage implied.
      const positive = runCli(
        "login",
        "claude",
        "work",
        "--register-only",
        "--max-overage",
        "200",
      );
      assert.equal(positive.status, 0, positive.stderr);
      assert.deepEqual(
        {
          included_only: account("claude:work").included_only,
          max_overage_usd: account("claude:work").max_overage_usd,
        },
        { included_only: false, max_overage_usd: 200 },
      );

      // Zero budget: included-quota-only, --no-overage strictness implied.
      const zero = runCli(
        "login",
        "claude",
        "strict",
        "--register-only",
        "--max-overage",
        "0",
      );
      assert.equal(zero.status, 0, zero.stderr);
      assert.deepEqual(
        {
          included_only: account("claude:strict").included_only,
          max_overage_usd: account("claude:strict").max_overage_usd,
        },
        { included_only: true, max_overage_usd: null },
      );

      // Re-login to an existing account updates the budget in place.
      const relogin = runCli(
        "login",
        "claude:work",
        "--register-only",
        "--max-overage",
        "50",
      );
      assert.equal(relogin.status, 0, relogin.stderr);
      assert.equal(account("claude:work").max_overage_usd, 50);

      // account set follows the same rule.
      const setRun = runCli(
        "account",
        "set",
        "claude:strict",
        "--max-overage",
        "25",
      );
      assert.equal(setRun.status, 0, setRun.stderr);
      assert.deepEqual(
        {
          included_only: account("claude:strict").included_only,
          max_overage_usd: account("claude:strict").max_overage_usd,
        },
        { included_only: false, max_overage_usd: 25 },
      );

      // Conflicts and bad values fail loudly.
      const conflict = runCli(
        "login",
        "claude",
        "personal",
        "--register-only",
        "--no-overage",
        "--max-overage",
        "10",
      );
      assert.notEqual(conflict.status, 0);
      assert.match(conflict.stderr, /Cannot pass both --no-overage and --max-overage/);

      const invalid = runCli(
        "login",
        "claude",
        "personal",
        "--register-only",
        "--max-overage",
        "abc",
      );
      assert.notEqual(invalid.status, 0);
      assert.match(invalid.stderr, /non-negative dollar amount/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});