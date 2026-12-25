import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discoverClaudeModels, runClaudeRequest } from "../src/claude-cli.ts";
import type { NativeFrame } from "../src/native-types.ts";

const posix = { skip: process.platform === "win32" };

/** Runs `run` with a stand-in for the `claude` program that holds `source`. */
async function withFake(source: string, run: (env: Record<string, string>, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "roam-claude-process-"));
  const executable = join(root, "claude");
  await writeFile(executable, source);
  await chmod(executable, 0o755);
  try {
    await run({ PI_CLAUDE_CODE_COMMAND: executable, PI_CLAUDE_CODE_CONFIG_DIR: root }, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const DISCOVERY = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type !== "control_request") continue;
  const models = [{ value: "haiku", displayName: "Haiku", description: "Haiku" }];
  console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { models } } }));
}
// Keeps stdout open after this process exited.
spawn("sleep", [process.env.FAKE_HOLD], { stdio: ["ignore", "inherit", "ignore"] }).unref();
`;

test("model discovery answers when Claude Code exits before its output ends", { ...posix, timeout: 5_000 }, () =>
  withFake(DISCOVERY, async (env) => {
    const models = await discoverClaudeModels({ ...env, FAKE_HOLD: "0.5" }, undefined, 3_000);
    assert.deepEqual(models.map(({ value }) => value), ["haiku"]);
  }));

test("model discovery keeps its time limit while an exited Claude Code's output stays open", { ...posix, timeout: 5_000 }, () =>
  withFake(DISCOVERY, async (env) => {
    await assert.rejects(discoverClaudeModels({ ...env, FAKE_HOLD: "4" }, undefined, 1_000), /timed out/);
  }));

test("model discovery fails, without crashing, when Claude Code cannot start", { ...posix, timeout: 5_000 }, () =>
  withFake("#!/nonexistent/interpreter\n", async (env) => {
    await assert.rejects(discoverClaudeModels(env, undefined, 3_000), { code: "ENOENT" });
  }));

const says = (text: string): NativeFrame => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
const turn = (env: Record<string, string>, cwd: string, frames: NativeFrame[], more: object = {}) =>
  runClaudeRequest({ model: "sonnet", cwd, frames, systemPrompt: "", manifest: [], extraBody: {}, env, timeoutMs: 5_000, ...more });

/** Logged in, but ends without reading what it is asked. */
const unread = (end: string) =>
  `#!/bin/sh\nif [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit; fi\n${end}\nexit 3\n`;

test("a request fails when Claude Code exits and something it started holds its input", { ...posix, timeout: 5_000 }, () =>
  withFake(unread("exec 3<&0\nsleep 3 <&3 >/dev/null 2>&1 &"), async (env, root) => {
    await assert.rejects(turn(env, root, [says("x".repeat(4_000_000))]), /stdin closed/);
  }));
