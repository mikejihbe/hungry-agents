import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, it } from "node:test";
import { collectLocalHttpHealth } from "../src/collectors/local-http.js";
import { detectOpenCodeEndpoint } from "../src/config/opencode-endpoint.js";
import { sandbox, tempDir, writeJson } from "./helpers.js";

describe("detectOpenCodeEndpoint", () => {
  it("reads the default provider's baseURL, apiKey and model", () => {
    const configPath = writeJson(join(tempDir(), "opencode.json"), {
      model: "omlx/Qwen4-35B",
      provider: { omlx: { options: { baseURL: "http://mac-studio:2222/v1", apiKey: "omlx-test-key" } } },
    });
    const { baseUrl, apiKey, model } = detectOpenCodeEndpoint({ configPath })!;
    assert.deepEqual([baseUrl, apiKey, model], ["http://mac-studio:2222", "omlx-test-key", "omlx/Qwen4-35B"]);
  });

  it("tolerates JSONC comments and returns null without a usable model", () => {
    const configPath = join(tempDir(), "opencode.jsonc");
    writeFileSync(configPath, '{\n  // default model\n  "provider": {}\n}\n');
    assert.equal(detectOpenCodeEndpoint({ configPath }), null);
  });

  it("passes over a config that names no usable endpoint, for the next one", () => {
    const home = tempDir();
    const provider = { a: { options: { baseURL: " http://a/v1/ ", apiKey: "" } } };
    writeJson(join(home, ".config", "opencode", "opencode.jsonc"), { model: "a/m/x", provider });
    for (const unusable of [
      { provider },
      { model: "a/m" },
      { model: "a", provider },
      { model: "a/", provider },
      { model: "b/m", provider },
      { model: 1, provider },
      { model: "a/m", provider: { a: {} } },
      { model: "a/m", provider: { a: { options: { baseURL: " " } } } },
    ]) {
      const explicit = writeJson(join(home, "mine.json"), unusable);
      assert.deepEqual(
        detectOpenCodeEndpoint({ env: { OPENCODE_CONFIG: explicit }, home }),
        { baseUrl: "http://a", apiKey: undefined, model: "a/m/x" },
        JSON.stringify(unusable),
      );
    }
    writeFileSync(join(home, "mine.json"), "{ broken");
    assert.equal(detectOpenCodeEndpoint({ configPath: join(home, "mine.json") }), null);
  });

  it("prefers XDG_CONFIG_HOME candidates under a fake home", () => {
    const home = tempDir();
    const xdg = join(home, "xdg");
    writeJson(join(xdg, "opencode", "opencode.json"), {
      model: "ollama/llama3",
      provider: { ollama: { options: { baseURL: "http://127.0.0.1:11434/v1" } } },
    });
    const detected = detectOpenCodeEndpoint({ env: { XDG_CONFIG_HOME: xdg }, home });
    assert.equal(detected?.baseUrl, "http://127.0.0.1:11434");
    assert.equal(detected?.apiKey, undefined);
  });
});

it("a health check asks for /v1/models once, however the URL ends, and sends any API key", async () => {
  const seen: Array<[url: string | undefined, auth: string | undefined]> = [];
  const server = createServer((req, res) => {
    seen.push([req.url, req.headers.authorization]);
    res.writeHead(req.url === "/v1/models" ? 200 : 404).end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const options of [{ base_url: `${root}/v1`, api_key: "secret-key" }, { base_url: root }]) {
      const res = await collectLocalHttpHealth(sandbox().account("opencode:test", { collector_options: options }));
      assert.equal(res.ok, true, res.error_msg ?? "");
      assert.deepEqual((res.debug_payload as { available_models: string[] }).available_models, ["qwen-test"]);
    }
  } finally {
    server.close();
  }
  assert.deepEqual(seen, [["/v1/models", "Bearer secret-key"], ["/v1/models", undefined]]);
});
