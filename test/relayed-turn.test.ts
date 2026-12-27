import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type AssistantMessage, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { cachedClaudeProcessCount, closeClaudeProcesses } from "../src/claude-cli.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import type { AnthropicStreamEvent } from "../src/native-types.ts";
import { streamClaudeCode } from "../src/stream.ts";

// Asks the relay as Claude Code does, naming its pid, and asks once more when told to. With FAKE_MERGE it leaves out
// answers that only think and joins the user messages around them. With FAKE_STALE it loses its first message after an answer.
const FAKE_CLAUDE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (event) => console.log(JSON.stringify(event));
const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, Number(ms)));
appendFileSync(import.meta.dirname + "/pids", process.pid + "\\n");
if (process.argv[2] === "auth") {
  await pause(process.env.FAKE_LOGIN_MS);
  send({ loggedIn: true });
  process.exit(0);
}
const usage = { input_tokens: 2, output_tokens: 1 };
const messages = [];
const merged = () => messages.reduce((kept, { role, content }) => {
  if (role === "assistant" && content.every(({ type }) => type === "thinking")) return kept;
  if (kept.at(-1)?.role !== role) return [...kept, { role, content }];
  return [...kept.slice(0, -1), { role, content: [...kept.at(-1).content, ...content] }];
}, []);
for await (const line of createInterface({ input: process.stdin })) {
  const { type, message, shouldQuery } = JSON.parse(line);
  messages.push({ role: type, content: message.content });
  if (shouldQuery === false) send({ type: "result", num_turns: 0 });
  if (type !== "user" || shouldQuery === false) continue;
  const ask = () => fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
    method: "POST", headers: { "x-pid": String(process.pid) }, body: JSON.stringify({ messages: process.env.FAKE_MERGE ? merged() : messages }),
  }).then((response) => response.text()).then(() => false, () => true);
  await pause(process.env.FAKE_WAIT_MS);
  const is_error = await ask();
  if (process.env.FAKE_ASK_TWICE) await ask();
  for (const isUsingOverage of JSON.parse(process.env.FAKE_OVERAGE ?? "[]")) send({ type: "rate_limit_event", rate_limit_info: { isUsingOverage } });
  messages.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
  if (process.env.FAKE_STALE) messages.shift();
  send({ type: "result", subtype: is_error ? "error_during_execution" : "success", is_error, usage });
}
`;

const usage = { input_tokens: 2, output_tokens: 1 };
const START: AnthropicStreamEvent = { type: "message_start", message: { id: "m", role: "assistant", content: [], usage } };
const ended = (stop_reason: string): AnthropicStreamEvent[] => [
  { type: "message_delta", delta: { stop_reason }, usage },
  { type: "message_stop" },
];
const textBlock = (text: string, index = 0): AnthropicStreamEvent[] => [
  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index },
];
const UNSIGNED: AnthropicStreamEvent[] = [
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
  { type: "content_block_stop", index: 0 },
];
const toolCall = (partial_json: string, index = 0): AnthropicStreamEvent[] => [
  { type: "content_block_start", index, content_block: { type: "tool_use", id: "t1", name: "mcp__pi__read", input: {} } },
  { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } },
  { type: "content_block_stop", index },
];
const sse = (events: AnthropicStreamEvent[]) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

type Ask = (messages: unknown[], options?: object) => Promise<AssistantMessage>;

/** Runs `run` against an endpoint that answers every request with `respond`. */
async function relayed(
  respond: (request: http.IncomingMessage, response: http.ServerResponse, body: string) => void,
  /** `running`: the stand-ins that run now. */
  run: (ask: Ask, running: () => Promise<number[]>) => Promise<void>,
  env: Record<string, string> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "roam-claude-relayed-"));
  const executable = join(root, "claude.mjs");
  const upstream = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => (body += chunk)).once("end", () => respond(request, response, body));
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
    await run(
      (messages, options) =>
        streamClaudeCode(model, { messages } as never, { env: { ...base, ...env }, timeoutMs: 5_000, ...options } as never).result(),
      async () => {
        const pids = (await readFile(join(root, "pids"), "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
        return pids.filter((pid) => {
          try {
            return process.kill(pid, 0);
          } catch {
            return false;
          }
        });
      },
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

test("accepts a thinking block without a signature", () =>
  relayed(streams(sse([START, ...UNSIGNED, ...ended("max_tokens")])), async (ask) => {
    const answer = await ask([says("hi")]);
    assert.equal(answer.stopReason, "length", answer.errorMessage);
    assert.equal(answer.content[0]?.type, "thinking");
  }));

const result = { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "r" }], isError: false, timestamp: 0 };
for (const [label, events, results, replayed] of [
  ["alone", ended("max_tokens"), [], []],
  ["before an empty text", [...textBlock("", 1), ...ended("max_tokens")], [], []],
  ["before text", [...textBlock("ans", 1), ...ended("end_turn")], [], ["text"]],
  ["before a tool call", [...toolCall('{"path":"/a"}', 1), ...ended("tool_use")], [result], ["tool_use"]],
] as const) {
  for (const [mode, options, env] of [
    ["", {}, {}],
    [" in a session", { sessionId: `unsigned ${label}` }, {}],
    [" when Claude Code joins messages", {}, { FAKE_MERGE: "1" }],
  ] as const) {
    test(`goes on after unsigned thinking ${label}${mode}`, () => {
      const sent: { role: string; content: { type: string; signature?: string }[] }[][] = [];
      return relayed(
        (request, response, body) => {
          const { messages } = JSON.parse(body);
          sent.push(messages);
          if (sent.length === 1) return streams(sse([START, ...UNSIGNED, ...events]))(request, response);
          // Anthropic refuses thinking without its signature.
          if (messages.some(({ content }: (typeof sent)[0][0]) => content.some(({ type, signature }) => type === "thinking" && !signature))) {
            return response.writeHead(400).end('{"error":{"message":"thinking.signature: Field required"}}');
          }
          streams(sse([START, ...textBlock("fine"), ...ended("end_turn")]))(request, response);
        },
        async (ask) => {
          const history: unknown[] = [says("one")];
          const first = await ask(history, options);
          assert.notEqual(first.stopReason, "error", first.errorMessage);
          // As conversations stored it: the carrier holds the thinking.
          assert.match(JSON.stringify(first.diagnostics), /"thinking":"hm"/);
          for (const more of [[first, ...results, says("two")], [says("three")]]) {
            history.push(...more);
            const next = await ask(history, options);
            assert.equal(next.stopReason, "stop", next.errorMessage);
            history.push(next);
          }
          assert.deepEqual(sent[1]!.filter(({ role }) => role === "assistant").flatMap(({ content }) => content.map(({ type }) => type)), replayed);
        },
        env,
      );
    });
  }
}

for (const [label, partial_json] of [["cut off", '{"path":"/a'], ["not an object", "[1]"]] as const) {
  test(`ends a turn whose tool arguments are ${label} by its stop reason`, () =>
    relayed(streams(sse([START, ...toolCall(partial_json), ...ended("max_tokens")])), async (ask) => {
      const answer = await ask([says("hi")]);
      assert.equal(answer.stopReason, "length", answer.errorMessage);
      assert.deepEqual(answer.content, [{ type: "toolCall", id: "t1", name: "read", arguments: {} }]);
    }));
}

test("reads tool arguments only once they are whole", () => {
  const [start, delta, stop] = toolCall('{"path":"/a"}');
  const more = { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "}" } } as const;
  return relayed(streams(sse([START, start!, delta!, more, stop!, ...ended("max_tokens")])), async (ask) => {
    const answer = await ask([says("hi")]);
    assert.equal(answer.stopReason, "length", answer.errorMessage);
    assert.deepEqual(answer.content, [{ type: "toolCall", id: "t1", name: "read", arguments: {} }]);
  });
});

test("runs a tool call that names no input and gets an empty delta", () => {
  const [start, ...rest] = toolCall("");
  const call = structuredClone(start) as { content_block: { input?: object } };
  delete call.content_block.input;
  return relayed(streams(sse([START, call as never, ...rest, ...ended("tool_use")])), async (ask) => {
    const answer = await ask([says("hi")]);
    assert.equal(answer.stopReason, "toolUse", answer.errorMessage);
    assert.deepEqual(answer.content, [{ type: "toolCall", id: "t1", name: "read", arguments: {} }]);
  });
});

for (const [label, partial_json] of [
  ["cut off", '{"command":"rm -rf /tmp/ab'],
  ["followed by more", '{"command":"ls"}}'],
  ["a list", "[1]"],
  ["null", "null"],
] as const) {
  test(`runs no tool whose arguments are ${label}`, () =>
    relayed(streams(sse([START, ...toolCall(partial_json), ...ended("tool_use")])), async (ask) => {
      const answer = await ask([says("hi")]);
      assert.equal(answer.stopReason, "error", JSON.stringify(answer.content));
      assert.equal(isRetryableAssistantError(answer), true, answer.errorMessage);
    }));
}

test("keeps a complete answer that half an event follows", () =>
  relayed(streams(`${sse([START, ...textBlock("ok"), ...ended("end_turn")])}data: {"type":"pi`), async (ask) => {
    const answer = await ask([says("hi")]);
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
  }));

test("tries again when a stream ends inside an event", () =>
  relayed(streams(`${sse([START, ...textBlock("ok")])}data: {"type":"message_de`), async (ask) => {
    const answer = await ask([says("hi")]);
    assert.equal(answer.stopReason, "error");
    assert.equal(isRetryableAssistantError(answer), true, answer.errorMessage);
  }));

for (const [label, body] of [
  ["between events", sse([START, ...textBlock("part")])],
  ["inside its first event", 'event: message_start\ndata: {"type":"message_st'],
  ["after a comment", ": hello\n\n"],
] as const) {
  test(`tries again when an event stream under another content type drops ${label}`, () =>
    relayed(
      (_request, response) => response.writeHead(200, { "content-type": "text/plain" }).end(body),
      async (ask) => {
        const answer = await ask([says("hi")]);
        assert.equal(answer.stopReason, "error");
        assert.equal(isRetryableAssistantError(answer), true, answer.errorMessage);
        assert.doesNotMatch(answer.errorMessage!, /upstream said|message_start|hello/);
      },
    ));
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

test("answers on a new process when a kept one has lost its history", () => {
  const pids: string[] = [];
  return relayed(
    (request, response) => {
      pids.push(String(request.headers["x-pid"]));
      streams(sse([START, ...textBlock("ok"), ...ended("end_turn")]))(request, response);
    },
    async (ask) => {
      const options = { sessionId: "stale" };
      const first = await ask([says("one")], options);
      const second = await ask([says("one"), first, says("two")], options);
      assert.equal(second.stopReason, "stop", second.errorMessage);
      assert.equal(new Set(pids).size, 2);
    },
    { FAKE_STALE: "1" },
  );
});

test("asks only once when the upstream drops the request of a kept process", () => {
  let asked = 0;
  return relayed(
    (request, response) => {
      if (++asked > 1) return response.destroy();
      streams(sse([START, ...textBlock("ok"), ...ended("end_turn")]))(request, response);
    },
    async (ask) => {
      const options = { sessionId: "dropped" };
      const first = await ask([says("one")], options);
      const second = await ask([says("one"), first, says("two")], options);
      assert.equal(second.stopReason, "error");
      assert.equal(asked, 2);
    },
  );
});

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

const ANSWER = sse([START, ...textBlock("ok"), ...ended("end_turn")]);

// Each stage of a turn a close can fall in: `warm`, a turn before it; `turns`, how many run at once.
for (const [stage, env, { warm = false, turns = 1 }] of [
  ["checks the login", { FAKE_LOGIN_MS: "600" }, {}],
  ["starts Claude Code", { FAKE_WAIT_MS: "600" }, {}],
  ["goes on with a kept process", { FAKE_WAIT_MS: "600" }, { warm: true }],
  ["runs two turns", { FAKE_WAIT_MS: "600" }, { turns: 2 }],
] as [string, Record<string, string>, { warm?: boolean; turns?: number }][]) {
  test(`keeps nothing of a session closed while it ${stage}`, () =>
    relayed(
      streams(ANSWER),
      async (ask, running) => {
        const options = { sessionId: "closed" };
        const history: unknown[] = [says("one")];
        if (warm) history.push(await ask(history, options), says("two"));
        const open = Array.from({ length: turns }, () => ask(history, options));
        const other = ask([says("hi")], { sessionId: "other" });
        await delay(300);
        await closeClaudeProcesses("closed");
        for (const answer of await Promise.all(open)) {
          assert.equal(answer.stopReason, "error");
          assert.match(answer.errorMessage!, /session was closed/);
          assert.equal(isRetryableAssistantError(answer), false);
        }
        assert.equal((await other).stopReason, "stop", (await other).errorMessage);
        assert.equal(cachedClaudeProcessCount(), 1);
        assert.equal((await running()).length, 1);
        const next = await ask([says("again")], options);
        assert.equal(next.stopReason, "stop", next.errorMessage);
      },
      env,
    ));
}

test("leaves nothing running once a close has ended", () =>
  relayed(
    streams(ANSWER),
    async (ask, running) => {
      const answer = ask([says("one")], { sessionId: "closed" });
      await delay(300);
      await closeClaudeProcesses("closed");
      assert.deepEqual([cachedClaudeProcessCount(), await running()], [0, []]);
      await answer;
    },
    { FAKE_LOGIN_MS: "600" },
  ));
