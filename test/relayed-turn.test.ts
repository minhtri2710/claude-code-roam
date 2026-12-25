import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type AssistantMessage, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { closeClaudeProcesses } from "../src/claude-cli.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import type { AnthropicStreamEvent } from "../src/native-types.ts";
import { streamClaudeCode } from "../src/stream.ts";

// Asks the relay as Claude Code does, naming its pid, and asks once more when told to.
const FAKE_CLAUDE = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (event) => console.log(JSON.stringify(event));
if (process.argv[2] === "auth") {
  send({ loggedIn: true });
  process.exit(0);
}
const usage = { input_tokens: 2, output_tokens: 1 };
const messages = [];
for await (const line of createInterface({ input: process.stdin })) {
  const { type, message, shouldQuery } = JSON.parse(line);
  messages.push({ role: type, content: message.content });
  if (shouldQuery === false) send({ type: "result", num_turns: 0 });
  if (type !== "user" || shouldQuery === false) continue;
  const ask = () => fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
    method: "POST", headers: { "x-pid": String(process.pid) }, body: JSON.stringify({ messages }),
  }).then((response) => response.text()).catch(() => {});
  await ask();
  if (process.env.FAKE_ASK_TWICE) await ask();
  for (const isUsingOverage of JSON.parse(process.env.FAKE_OVERAGE ?? "[]")) send({ type: "rate_limit_event", rate_limit_info: { isUsingOverage } });
  messages.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
  send({ type: "result", subtype: "success", is_error: false, usage });
}
`;

const usage = { input_tokens: 2, output_tokens: 1 };
const START: AnthropicStreamEvent = { type: "message_start", message: { id: "m", role: "assistant", content: [], usage } };
const ended = (stop_reason: string): AnthropicStreamEvent[] => [
  { type: "message_delta", delta: { stop_reason }, usage },
  { type: "message_stop" },
];
const textBlock = (text: string): AnthropicStreamEvent[] => [
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
];
const sse = (events: AnthropicStreamEvent[]) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

type Ask = (messages: unknown[], options?: object) => Promise<AssistantMessage>;

/** Runs `run` against an endpoint that answers every request with `respond`. */
async function relayed(
  respond: (request: http.IncomingMessage, response: http.ServerResponse) => void,
  run: (ask: Ask) => Promise<void>,
  env: Record<string, string> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "roam-claude-relayed-"));
  const executable = join(root, "claude.mjs");
  const upstream = http.createServer((request, response) => {
    request.resume().once("end", () => respond(request, response));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  try {
    await writeFile(executable, FAKE_CLAUDE);
    await chmod(executable, 0o755);
    const base = {
      PI_CLAUDE_CODE_COMMAND: executable,
      PI_CLAUDE_CODE_CONFIG_DIR: root,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    };
    const model = CLAUDE_CODE_MODELS.find(({ id }) => id === "claude-opus-5-5")!;
    await run((messages, options) =>
      streamClaudeCode(model, { messages } as never, { env: { ...base, ...env }, timeoutMs: 5_000, ...options } as never).result(),
    );
  } finally {
    await closeClaudeProcesses();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

const says = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
const streams = (body: string) => (_request: http.IncomingMessage, response: http.ServerResponse) => {
  response.writeHead(200, { "content-type": "text/event-stream" }).end(body);
};

test("accepts a thinking block without a signature", () => {
  const thinking: AnthropicStreamEvent[] = [
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
    { type: "content_block_stop", index: 0 },
  ];
  return relayed(streams(sse([START, ...thinking, ...ended("max_tokens")])), async (ask) => {
    const answer = await ask([says("hi")]);
    assert.equal(answer.stopReason, "length", answer.errorMessage);
    assert.equal(answer.content[0]?.type, "thinking");
  });
});

for (const [label, partial_json] of [["cut off", '{"path":"/a'], ["not an object", "[1]"]] as const) {
  test(`ends a turn whose tool arguments are ${label} by its stop reason`, () => {
    const call: AnthropicStreamEvent[] = [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "mcp__pi__read", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } },
      { type: "content_block_stop", index: 0 },
    ];
    return relayed(streams(sse([START, ...call, ...ended("max_tokens")])), async (ask) => {
      const answer = await ask([says("hi")]);
      assert.equal(answer.stopReason, "length", answer.errorMessage);
      assert.deepEqual(answer.content, [{ type: "toolCall", id: "t1", name: "read", arguments: {} }]);
    });
  });
}

test("reads a last event that no blank line ends", () =>
  relayed(streams(sse([START, ...textBlock("ok"), ...ended("end_turn")]).trimEnd()), async (ask) => {
    const answer = await ask([says("hi")]);
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
  }));

test("shows an answer that is no event stream instead of retrying it", () =>
  relayed(
    (_request, response) => response.writeHead(200, { "content-type": "text/html" }).end("<p>Sign in to the gateway</p>"),
    async (ask) => {
      const answer = await ask([says("hi")]);
      assert.equal(answer.stopReason, "error");
      assert.match(answer.errorMessage!, /Sign in to the gateway/);
      assert.equal(isRetryableAssistantError(answer), false);
    },
  ));

test("does not continue a process whose further request was denied", () =>
  relayed(
    (request, response) => streams(sse([START, ...textBlock(String(request.headers["x-pid"])), ...ended("end_turn")]))(request, response),
    async (ask) => {
      const options = { sessionId: "denied" };
      const first = await ask([says("one")], options);
      assert.equal(first.stopReason, "stop", first.errorMessage);
      const second = await ask([says("one"), first, says("two")], options);
      assert.equal(second.stopReason, "stop", second.errorMessage);
      assert.notDeepEqual(second.content, first.content);
    },
    { FAKE_ASK_TWICE: "1" },
  ));

test("stops for usage credits also when a later report of the turn says otherwise", () =>
  relayed(
    streams(sse([START, ...textBlock("ok"), ...ended("end_turn")])),
    async (ask) => {
      const answer = await ask([says("hi")]);
      assert.equal(answer.stopReason, "error");
      assert.match(answer.errorMessage!, /usage credits/);
    },
    { FAKE_OVERAGE: "[true,false]" },
  ));
