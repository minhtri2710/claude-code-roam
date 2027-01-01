import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { type AssistantMessage, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { captureProcess, discoverClaudeModels, getClaudeStatus, LOGIN_HINT, runClaudeRequest } from "../src/claude-cli.ts";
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

test("a command that takes too long is stopped with the processes it started", { ...posix, timeout: 10_000 }, () =>
  withFake('#!/bin/sh\nsleep 5 &\necho $! > "$1"\nwait\n', async (env, root) => {
    const file = join(root, "pid");
    await assert.rejects(captureProcess(env.PI_CLAUDE_CODE_COMMAND!, [file], { PATH: process.env.PATH! }, undefined, 500));
    const pid = Number(await readFile(file, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }));

/**
 * Checks the login with a stand-in whose nth call runs the nth of `calls`, the last one also after that. Answers the
 * outcome and how many calls there were, and fails when one of their processes still runs.
 */
async function status(calls: string[], { limit = 1_500, abortAfter }: { limit?: number; abortAfter?: number } = {}) {
  const cases = calls.map((call, index) => `${index === calls.length - 1 ? "*" : index + 1}) ${call} ;;`).join("\n");
  const source = `#!/bin/sh\necho $$ >> "$PIDS"\necho x >> "$PIDS.calls"\ncase $(($(wc -l < "$PIDS.calls"))) in\n${cases}\nesac\n`;
  let outcome: Awaited<ReturnType<typeof getClaudeStatus>> | undefined;
  let error: unknown;
  let count = 0;
  await withFake(source, async (env, root) => {
    const PIDS = join(root, "pids");
    const signal = abortAfter === undefined ? undefined : AbortSignal.timeout(abortAfter);
    await getClaudeStatus({ ...env, PATH: process.env.PATH, PIDS }, signal, limit).then(
      (value) => (outcome = value),
      (reason) => (error = reason),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    count = (await readFile(`${PIDS}.calls`, "utf8")).trim().split("\n").length;
    for (const pid of (await readFile(PIDS, "utf8")).trim().split("\n")) assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
  });
  return { outcome, error, count };
}
const HANGS = 'sleep 20 & echo $! >> "$PIDS"; wait';
const ANSWERS = `echo '{"loggedIn":true}'`;

test("a status check that outlives its limit is tried once more", { ...posix, timeout: 15_000 }, async () => {
  const { outcome, count } = await status([HANGS, ANSWERS]);
  assert.equal(outcome?.loggedIn, true, outcome?.detail);
  assert.equal(count, 2);
});

test("a status check that outlives its limit twice says that it timed out", { ...posix, timeout: 15_000 }, async () => {
  const { outcome, count } = await status([HANGS], { limit: 700 });
  assert.equal(outcome?.detail, "Claude Code status check failed: timed out after 700 ms");
  assert.equal(outcome?.diagnostic, true);
  assert.equal(count, 2);
});

for (const [when, abortAfter, calls] of [["first", 700, 1], ["second", 2_200, 2]] as const) {
  test(`an abort ends a status check in its ${when} try`, { ...posix, timeout: 15_000 }, async () => {
    const started = Date.now();
    const { outcome, error, count } = await status([HANGS], { abortAfter });
    assert.equal(outcome, undefined);
    assert.ok(error);
    assert.equal(count, calls);
    assert.ok(Date.now() - started < abortAfter + 700);
  });
}

test("a logout and a crash of the status check are reported without another try", { ...posix, timeout: 15_000 }, async () => {
  const logout = await status([`echo '{"loggedIn":false}'; exit 1`, ANSWERS]);
  assert.deepEqual([logout.outcome?.detail, logout.outcome?.diagnostic, logout.count], [LOGIN_HINT, undefined, 1]);
  const crash = await status(["kill -KILL $$", ANSWERS]);
  assert.equal(crash.outcome?.detail, "Claude Code status check failed: Claude Code exited from signal SIGKILL");
  assert.equal(crash.count, 1);
});

/**
 * Runs turns with a stand-in whose nth login check runs the nth of `calls`, the last one also after that. Time is
 * mocked: `after` lets each of `times` pass once another check has started, then aborts the turn or lets the checks
 * that are SLOW answer, and gives the turn's error.
 */
async function turns(
  context: TestContext,
  calls: string[],
  run: (after: (times: number[], abort?: AbortController) => Promise<Error>, log: () => Promise<string[]>) => Promise<void>,
) {
  const wait = setTimeout;
  const cases = calls.map((call, index) => `${index === calls.length - 1 ? "*" : index + 1}) ${call} ;;`).join("\n");
  const source = `#!/bin/sh\necho "$1" >> "$LOG"\n[ "$1" = auth ] || exit 3\ncase $(($(grep -c auth "$LOG"))) in\n${cases}\nesac\n`;
  await withFake(source, async (env, root) => {
    const LOG = join(root, "log");
    const GO = join(root, "go");
    const log = async () => (await readFile(LOG, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
    context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    await run(async (times, abort) => {
      await rm(GO, { force: true });
      let checks = (await log()).length;
      let error: Error | undefined;
      const ended = turn({ ...env, PATH: process.env.PATH!, PIDS: join(root, "pids"), LOG, GO }, root, [says("hi")], {
        signal: abort?.signal,
      }).then(() => assert.fail("the stand-in answers no turn"), (reason: Error) => (error = reason));
      for (const time of times) {
        checks++;
        while (!error && (await log()).length < checks) await new Promise((resolve) => wait(resolve, 10));
        context.mock.timers.tick(time);
      }
      if (abort) {
        // Time for a check that ran out to end by itself.
        await new Promise((resolve) => wait(resolve, 200));
        abort.abort();
      } else await writeFile(GO, "");
      return ended;
    }, log);
    context.mock.timers.reset();
  });
}
const SLOW = 'while [ ! -e "$GO" ]; do sleep 0.05; done';

test("a login check that answers after 30 s is not started again", { ...posix, timeout: 15_000 }, (context) =>
  turns(context, [`${SLOW}; ${ANSWERS}`], async (after, log) => {
    assert.doesNotMatch((await after([30_000])).message, /status check failed/);
    assert.deepEqual(await log(), ["auth", "-p"]);
  }));

test("a turn goes on when its login check hangs once and then answers after 30 s", { ...posix, timeout: 15_000 }, (context) =>
  turns(context, [HANGS, `${SLOW}; ${ANSWERS}`], async (after, log) => {
    assert.doesNotMatch((await after([50_000, 30_000])).message, /status check failed/);
    assert.deepEqual(await log(), ["auth", "auth", "-p"]);
  }));

test("a login check that hangs twice ends the turn with an error Pi retries, also after a good login", { ...posix, timeout: 15_000 }, (context) =>
  turns(context, [ANSWERS, HANGS], async (after, log) => {
    await after([]);
    context.mock.timers.tick(61_000);
    const { message } = await after([50_000, 50_000]);
    assert.equal(message, "Claude Code status check failed: timed out after 50000 ms");
    assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: message } as AssistantMessage), true);
    assert.deepEqual(await log(), ["auth", "-p", "auth", "auth"]);
  }));

for (const [what, answer, said] of [
  ["a logout", `echo '{"loggedIn":false}'; exit 1`, LOGIN_HINT],
  ["an unreadable answer", "echo broken", "Claude Code status check failed (exit 0): unexpected auth status output: broken"],
] as const) {
  test(`${what} after a hang ends the turn, also after a good login`, { ...posix, timeout: 15_000 }, (context) =>
    turns(context, [ANSWERS, HANGS, `${SLOW}; ${answer}`], async (after, log) => {
      await after([]);
      context.mock.timers.tick(61_000);
      assert.equal((await after([50_000, 30_000])).message, said);
      assert.deepEqual(await log(), ["auth", "-p", "auth", "auth"]);
    }));
}

test("an abort ends a turn in the second try of its login check", { ...posix, timeout: 15_000 }, (context) =>
  turns(context, [HANGS, HANGS], async (after, log) => {
    assert.doesNotMatch((await after([50_000, 30_000], new AbortController())).message, /status check failed/);
    assert.deepEqual(await log(), ["auth", "auth"]);
  }));

/**
 * Runs `run` while killing does nothing to the stand-ins, each of which writes its process id to `pids` in the folder
 * and sleeps. Then ends them for real.
 */
async function unkillable(
  context: TestContext,
  source: string,
  run: (env: Record<string, string>, root: string, pids: () => Promise<number[]>, end: () => Promise<void>) => Promise<void>,
) {
  await withFake(`#!/bin/sh\necho $$ >> "$PIDS"\n${source}\n`, async (env, root) => {
    const PIDS = join(root, "pids");
    const pids = async () => (await readFile(PIDS, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
    const kill = process.kill;
    const end = async () => {
      for (const pid of await pids()) {
        try {
          kill.call(process, -pid, "SIGKILL");
        } catch {
          // It ended by itself.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    context.mock.method(process, "kill", () => true);
    context.mock.method(ChildProcess.prototype, "kill", () => true);
    try {
      await run({ ...env, PATH: process.env.PATH!, PIDS }, root, pids, end);
    } finally {
      await end();
      context.mock.restoreAll();
    }
  });
}
const within = async <T>(ms: number, what: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms)));
  return Promise.race([what, late]).finally(() => clearTimeout(timer));
};

test("a status check whose process survives the kill still answers", { ...posix, timeout: 15_000 }, (context) =>
  unkillable(context, "exec sleep 30", async (env, _root, pids) => {
    const status = await within(7_000, getClaudeStatus(env, undefined, 300));
    assert.equal(status.detail, "Claude Code status check failed: timed out after 300 ms");
    assert.equal((await pids()).length, 2);
  }));

test("Stop ends a turn whose process survives the kill, in its login check and while it answers", { ...posix, timeout: 20_000 }, async (context) => {
  for (const [source, count] of [
    ["exec sleep 30", 1],
    [`if [ "$1" = auth ]; then ${ANSWERS}; exit; fi\nexec sleep 30`, 2],
  ] as const) {
    await unkillable(context, source, async (env, root, pids) => {
      const abort = new AbortController();
      const ended = turn(env, root, [says("x".repeat(4_000_000))], { signal: abort.signal, sessionId: "stopped", timeoutMs: 30_000 });
      ended.catch(() => {});
      while ((await pids()).length < count) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 200));
      abort.abort();
      await assert.rejects(within(5_000, ended), (error: Error) => !/still waiting/.test(error.message));
    });
  }
});

test("no more is started while four processes survive the kill, until they end", { ...posix, timeout: 30_000 }, (context) =>
  unkillable(context, '[ -e "$PIDS.answers" ] && echo done && exit\nexec sleep 30', async (env, _root, pids, end) => {
    const start = () => captureProcess(env.PI_CLAUDE_CODE_COMMAND!, [], env, undefined, 300);
    for (let left = 0; left < 4; left++) await assert.rejects(within(5_000, start()), /timed out/);
    await assert.rejects(within(5_000, start()), /4 of its processes did not end/);
    assert.equal((await pids()).length, 4);
    await end();
    await writeFile(`${env.PIDS}.answers`, "");
    assert.equal((await start()).stdout, "done\n");
  }));

test("a session does not wait for another one's Claude Code to start", { ...posix, timeout: 10_000 }, () =>
  withFake(`#!/bin/sh\nif [ "$1" = auth ]; then sleep "$FAKE_LOGIN"; fi\nexit 3\n`, async (env, root) => {
    const ended: string[] = [];
    // Another configuration folder, so the login is checked for each.
    const start = (name: string, FAKE_LOGIN: string) =>
      turn({ ...env, PI_CLAUDE_CODE_CONFIG_DIR: join(root, name), FAKE_LOGIN }, root, [says("hi")])
        .catch(() => {})
        .then(() => ended.push(name));
    await Promise.all([start("slow", "2"), start("quick", "0")]);
    assert.deepEqual(ended, ["quick", "slow"]);
  }));
