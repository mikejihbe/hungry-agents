import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { detectOpenCodeEndpoint } from "../src/config/opencode-endpoint.js";
import { collectLocalHttpHealth } from "../src/collectors/local-http.js";
import type { AccountSpec } from "../src/types.js";

describe("detectOpenCodeEndpoint", () => {
  it("reads the default provider's baseURL, apiKey and model", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-oc-"));
    try {
      const configPath = join(tmp, "opencode.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          model: "omlx/Qwen4-35B",
          provider: {
            omlx: {
              npm: "@ai-sdk/openai-compatible",
              options: {
                baseURL: "http://mac-studio:2222/v1",
                apiKey: "omlx-test-key",
              },
            },
          },
        }),
      );
      const detected = detectOpenCodeEndpoint({ configPath });
      assert.ok(detected);
      assert.equal(detected.baseUrl, "http://mac-studio:2222");
      assert.equal(detected.apiKey, "omlx-test-key");
      assert.equal(detected.model, "omlx/Qwen4-35B");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("tolerates JSONC comments and returns null without a usable model", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-oc-"));
    try {
      const configPath = join(tmp, "opencode.jsonc");
      writeFileSync(
        configPath,
        '{\n  // default model\n  "provider": {}\n}\n',
      );
      assert.equal(detectOpenCodeEndpoint({ configPath }), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prefers XDG_CONFIG_HOME candidates under a fake home", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-oc-"));
    try {
      const xdg = join(tmp, "xdg");
      const dir = join(xdg, "opencode");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "opencode.json"),
        JSON.stringify({
          model: "ollama/llama3",
          provider: {
            ollama: { options: { baseURL: "http://127.0.0.1:11434/v1" } },
          },
        }),
      );
      const detected = detectOpenCodeEndpoint({
        env: { XDG_CONFIG_HOME: xdg },
        home: tmp,
      });
      assert.ok(detected);
      assert.equal(detected.baseUrl, "http://127.0.0.1:11434");
      assert.equal(detected.apiKey, undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function accountWith(options: AccountSpec["collector_options"]): AccountSpec {
  return {
    id: "opencode:test",
    cli: "opencode",
    enabled: true,
    tags: [],
    included_only: false,
    max_overage_usd: null,
    max_concurrency: 1,
    collector: "local-http",
    collector_options: options,
    profile_dir: null,
    env: {},
    extra_args: [],
    windows: [],
    models: {},
  } as unknown as AccountSpec;
}

describe("collectLocalHttpHealth", () => {
  let server: Server;
  let port: number;
  const seen: Array<{ url: string; auth: string | null }> = [];

  before(async () => {
    server = createServer((req, res) => {
      seen.push({
        url: req.url ?? "",
        auth: req.headers.authorization ?? null,
      });
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        port = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      }),
    );
  });

  after(() => server.close());

  it("does not double the /v1 segment and sends the api key", async () => {
    seen.length = 0;
    const result = await collectLocalHttpHealth(
      accountWith({
        base_url: `http://127.0.0.1:${port}/v1`,
        api_key: "secret-key",
      }),
    );
    assert.equal(result.ok, true, result.error_msg ?? "");
    assert.deepEqual(seen[0], {
      url: "/v1/models",
      auth: "Bearer secret-key",
    });
    assert.deepEqual(
      (result.debug_payload as { available_models: string[] })
        .available_models,
      ["qwen-test"],
    );
  });

  it("appends /v1/models to a bare root URL", async () => {
    seen.length = 0;
    const result = await collectLocalHttpHealth(
      accountWith({ base_url: `http://127.0.0.1:${port}` }),
    );
    assert.equal(result.ok, true, result.error_msg ?? "");
    assert.equal(seen[0]?.url, "/v1/models");
    assert.equal(seen[0]?.auth, null);
  });
});