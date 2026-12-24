import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeClaudeProcesses, runClaudeRequest } from "../src/claude-cli.ts";

const FAKE_CLAUDE = `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv[2] === "auth") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "oauth_token" }));
  process.exit(0);
}
const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
  method: "POST",
  headers: { authorization: "Bearer " + process.env.ANTHROPIC_AUTH_TOKEN },
  body: JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
});
await response.text();
const usage = { input_tokens: 2, output_tokens: 1 };
for await (const line of createInterface({ input: process.stdin })) {
  if (JSON.parse(line).type !== "user") continue;
  console.log(JSON.stringify({ type: "assistant", message: { id: "m_auth", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, usage }));
}
`;

for (const source of ["settings.json", "environment"] as const) {
  test(`forwards the gateway URL and token from ${source}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "roam-claude-gateway-"));
    const executable = join(root, "claude.mjs");
    const seen: Array<{ url?: string; authorization?: string }> = [];
    const server = http.createServer(async (request, response) => {
      seen.push({ url: request.url, authorization: request.headers.authorization });
      for await (const _chunk of request);
      const usage = { input_tokens: 2, output_tokens: 1 };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "message_start", message: { id: "m_auth", role: "assistant", content: [], usage } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
        { type: "message_stop" },
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const gateway = {
      ANTHROPIC_AUTH_TOKEN: "test-token",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`,
    };
    // The environment wins over settings.json, so these values must not be used.
    const unused = { ANTHROPIC_AUTH_TOKEN: "unused", ANTHROPIC_BASE_URL: "http://127.0.0.1:1" };
    try {
      await writeFile(executable, FAKE_CLAUDE);
      await chmod(executable, 0o755);
      await writeFile(join(root, "settings.json"), JSON.stringify({ env: source === "settings.json" ? gateway : unused }));
      const result = await runClaudeRequest({
        model: "sonnet",
        cwd: root,
        frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }],
        systemPrompt: "system",
        manifest: [],
        extraBody: {},
        env: {
          ANTHROPIC_AUTH_TOKEN: undefined,
          ANTHROPIC_BASE_URL: undefined,
          PI_CLAUDE_CODE_COMMAND: executable,
          PI_CLAUDE_CODE_CONFIG_DIR: root,
          ...(source === "environment" ? gateway : {}),
        },
        timeoutMs: 5_000,
      });
      assert.equal(result.message.id, "m_auth");
      assert.deepEqual(seen, [{ url: "/gateway/v1/messages", authorization: "Bearer test-token" }]);
    } finally {
      await closeClaudeProcesses();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
}
