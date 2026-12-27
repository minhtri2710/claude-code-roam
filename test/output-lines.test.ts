import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { closeClaudeProcesses, discoverClaudeModels, outputLines } from "../src/claude-cli.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import { streamClaudeCode } from "../src/stream.ts";

// JSON allows both raw inside a string.
const TEXT = "a\u2028b\u2029c";

// Answers with thinking, text and a tool call that hold TEXT. FAKE_SPLIT cuts its output inside every such character,
// FAKE_END says what ends a line, FAKE_LAST leaves the last line without an end and exits, FAKE_CALL first has the
// inventory answer the tool call.
const FAKE_CLAUDE = `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { writeSync } from "node:fs";
const TEXT = ${JSON.stringify(TEXT)};
const pause = () => new Promise((resolve) => setTimeout(resolve, 15));
const write = async (text) => {
  let bytes = Buffer.from(text);
  for (let at; process.env.FAKE_SPLIT && (at = bytes.indexOf(Buffer.from([0xe2, 0x80]))) >= 0; bytes = bytes.subarray(at + 2)) {
    writeSync(1, bytes.subarray(0, at + 2));
    await pause();
  }
  writeSync(1, bytes);
};
const send = (event, end = process.env.FAKE_END ?? "\\n") => write(JSON.stringify(event) + end);
if (process.argv[2] === "auth") { await send({ loggedIn: true }); process.exit(0); }
const usage = { input_tokens: 2, output_tokens: 1 };
const input = { text: TEXT };
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") {
    const models = [{ value: "nova", displayName: TEXT, description: TEXT }];
    await send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { models } } });
  }
  if (frame.type !== "user" || frame.shouldQuery === false) continue;
  if (process.env.FAKE_CALL) {
    const { command, args, env } = JSON.parse(process.argv[process.argv.indexOf("--mcp-config") + 1]).mcpServers.pi;
    const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "say", arguments: input } });
    const answer = execFileSync(command, args, { input: call + "\\n", encoding: "utf8", env: { ...process.env, ...env } });
    if (!answer) throw new Error("the inventory gave no answer");
  }
  const content = [
    { type: "thinking", thinking: TEXT, signature: "s" },
    { type: "text", text: TEXT },
    { type: "tool_use", id: "t1", name: "mcp__pi__say", input },
  ];
  const message = { id: "m", role: "assistant", content: [], usage };
  const deltas = [
    [{ type: "thinking_delta", thinking: TEXT }, { type: "signature_delta", signature: "s" }],
    [{ type: "text_delta", text: TEXT }],
    [{ type: "input_json_delta", partial_json: JSON.stringify(input) }],
  ];
  const empty = [{ type: "thinking", thinking: "" }, { type: "text", text: "" }, { ...content[2], input: {} }];
  const events = [
    { type: "message_start", message },
    ...deltas.flatMap((all, index) => [
      { type: "content_block_start", index, content_block: empty[index] },
      ...all.map((delta) => ({ type: "content_block_delta", index, delta })),
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage },
    { type: "message_stop" },
  ];
  for (const event of events) await send({ type: "stream_event", event });
  await send({ type: "assistant", message: { ...message, content, stop_reason: "tool_use" } });
  await send({ type: "result", subtype: "error_max_turns", is_error: true, usage }, process.env.FAKE_LAST ? "" : undefined);
  if (process.env.FAKE_LAST) process.exit(0);
}
`;

async function standIn(run: (env: Record<string, string>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "roam-claude-lines-"));
  try {
    const executable = join(root, "claude.mjs");
    await writeFile(executable, FAKE_CLAUDE);
    await chmod(executable, 0o755);
    await run({ PI_CLAUDE_CODE_COMMAND: executable, PI_CLAUDE_CODE_CONFIG_DIR: root });
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
}

for (const [label, how] of [
  ["", {}],
  [" cut in two", { FAKE_SPLIT: "1" }],
  [" in lines that end with \\r\\n", { FAKE_END: "\r\n" }],
  [" before a last line without an end", { FAKE_LAST: "1" }],
  [" in a tool call the inventory answers", { FAKE_CALL: "1" }],
] as [string, Record<string, string>][]) {
  test(`keeps U+2028 and U+2029${label}`, () =>
    standIn(async (env) => {
      const model = CLAUDE_CODE_MODELS.find(({ id }) => id === "claude-opus-5-5")!;
      const messages = [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }];
      const answer = await streamClaudeCode(model, { messages } as never, { env: { ...env, ...how }, timeoutMs: 5_000 } as never).result();
      assert.equal(answer.stopReason, "toolUse", answer.errorMessage);
      assert.deepEqual(
        answer.content.map((block) => (block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : block.arguments)),
        [TEXT, TEXT, { text: TEXT }],
      );
    }));
}

async function linesOf(chunks: Iterable<Buffer>) {
  const lines: string[] = [];
  for await (const line of outputLines(Readable.from(chunks, { objectMode: false }))) lines.push(line);
  return lines;
}

test("ends a line only at \\n and drops a \\r before it", async () => {
  const lines = await linesOf(["a\rb\r", "\n\nc", "\u0085d\nlast"].map((text) => Buffer.from(text)));
  assert.deepEqual(lines, ["a\rb", "", "c\u0085d", "last"]);
});

test("reads a very long line in small chunks without slowing down", { timeout: 10_000 }, async () => {
  const chunks = 200_000;
  const output = (function* () {
    for (let n = 0; n < chunks; n++) yield Buffer.alloc(100, "x");
    yield Buffer.from("\n");
  })();
  assert.deepEqual((await linesOf(output)).map(({ length }) => length), [chunks * 100]);
});

test("discovers a model whose name holds U+2028 and U+2029", () =>
  standIn(async (env) => {
    assert.deepEqual(await discoverClaudeModels(env), [{ value: "nova", displayName: TEXT, description: TEXT }]);
  }));
