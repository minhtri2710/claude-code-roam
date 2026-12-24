import assert from 'node:assert/strict';
import { mkdtemp, readFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as bg, until, withAbortSignal, withTicks } from '@earendil-works/pi-roam/v1';
import { makeThing, Things } from '@earendil-works/pi-roam/v1/server';
import { owner, person, testServer, testHarness, TEST_MODEL_PROVIDER, builtInPlugin, ids, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { AgentKind } from '@earendil-works/pi-roam/v1/sessions';
import { SessionSettings } from '@earendil-works/pi-roam/v1/worker/harness';
import { normalizeContext, ROOT_CONVERSATION_ID } from '@earendil-works/pi-roam/v1/worker';
import { ClaudeCode } from '../contract.ts';
import { streamClaudeCode } from '../src/stream.ts';
import { CLAUDE_CODE_MODELS } from '../src/model-catalog.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const exe = fileURLToPath(new URL('./fixtures/claude.mjs', import.meta.url));
const model = CLAUDE_CODE_MODELS.find(model => model.id === 'claude-haiku-4-5-20251001')!;

async function fixture<T>(run: (log: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'roam-claude-test-'));
  const log = join(dir, 'fixture.log');
  const restore = { PI_CLAUDE_CODE_COMMAND: process.env.PI_CLAUDE_CODE_COMMAND, ROAM_CLAUDE_TEST_LOG: process.env.ROAM_CLAUDE_TEST_LOG };
  Object.assign(process.env, { PI_CLAUDE_CODE_COMMAND: exe, ROAM_CLAUDE_TEST_LOG: log });
  try { return await run(log); }
  finally {
    for (const [key, value] of Object.entries(restore)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await unlink(log).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  }
}

async function stoppedPid(log: string) {
  for (let n = 0; n < 200; n++) {
    const text = await readFile(log, 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
    const last = text.trim().split('\n').at(-1);
    if (last?.includes('stopPid')) return Number(JSON.parse(last).stopPid);
    await delay(25);
  }
  assert.fail('Claude subprocess did not reach its stall');
}

test('abort after a streamed text delta terminates Claude Code', () => fixture(async log => {
  const abort = new AbortController();
  const stream = streamClaudeCode(model, normalizeContext({ messages: [{role:'user',content:'ROAM_STOP_TEST',timestamp:0}] }), {signal:abort.signal, timeoutMs:5000});
  for await (const event of stream) {
    if (event.type !== 'text_delta') continue;
    assert.equal(event.delta, 'ROAM_FIXTURE_OK');
    const pid = await stoppedPid(log);
    abort.abort();
    assert.equal((await stream.result()).stopReason, 'aborted');
    assert.throws(() => process.kill(pid, 0), {code:'ESRCH'});
    return;
  }
  assert.fail('No streamed delta');
}));

test('Roam holds the provider only where made by the owner and dispatches the stream', () => fixture(async (log) => {
  const ctx = withAbortSignal(AbortSignal.timeout(20000), bg);

  const server = await testServer({plugins:[root,TEST_MODEL_PROVIDER]},ctx);

  try {
    const harness = await testHarness(server,{plugins:[root,builtInPlugin('providers')],settings:'agent thing'},ctx);
    try {

      const by = await owner(server,ctx);
      const other = await person(server,{name:'Test Admin',role:'admin',in:[harness.workspace]},ctx);

      const make = (who: typeof by) => server.host.root(async c => makeThing(await c.get(Things,{}),ClaudeCode,{
        workspace:harness.workspace,name:'Claude Code test',input:{},by:{kind:'person',person:who.person},
      },c),ctx);
      await assert.rejects(make(other), /Only a Pi owner/);

      const {thing} = await make(by);

      const held = await harness.held(thing,()=>true,ctx);
      assert.equal(held.kind, ClaudeCode.name);
      // Only discovery knows this model, and its route differs from its id.
      const choice = { provider: thing, model: ids.model('claude-nova-9'), thinking: 'off' as const };
      const store = await thingsStore(server.host,ctx);
      const agent = (await store.placesIn(harness.workspace,ctx)).find(row => row.kind === AgentKind.name)!;
      const client = await server.client(by,ctx);
      await client.root(async c => {
        const ref = await c.get(AgentKind.contract,{workspace:harness.workspace,thing:agent.thing});
        await withTicks(ref,'configure')!.setModel({conversation:ids.conversation("1"),model:choice},c);
      },ctx);
      const settings = await harness.host.registry(SessionSettings,ctx);
      await until(settings, (row) => row?.known === true && row.conversations.get(ids.conversation("1"))?.model?.provider === thing, ctx);
      const durable = (await harness.harness(ctx)).durable;
      const conversation = (await durable.conversation(ROOT_CONVERSATION_ID,ctx))!;
      const lastAnswer = async () => (await conversation.context(ctx)).entries
        .flatMap(entry => entry.model ?? []).findLast(message => message.role === 'assistant');
      await harness.ask('ROAM_TEXT_TEST',ctx);
      let answer = await lastAnswer();
      assert.equal(answer?.stopReason, 'stop', answer?.errorMessage ?? 'no assistant');
      assert.deepEqual(answer?.content, [{type:'text',text:'ROAM_FIXTURE_OK'}]);
      await harness.ask('ROAM_TOOL_TEST',ctx);
      answer = await lastAnswer();
      assert.equal(answer?.stopReason, 'stop', answer?.errorMessage ?? 'no assistant');
      assert.deepEqual(answer?.content, [{type:'text',text:'ROAM_TOOL_ROUNDTRIP_OK'}]);
      const observations = (await readFile(log,'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(observations, [{inert:true,model:'claude-nova-9[1m]'},{toolResult:true}]);
      const pending = harness.ask('ROAM_STOP_TEST',ctx);
      try {
        const pid = await stoppedPid(log);
        await conversation.abort(ctx);
        assert.throws(() => process.kill(pid,0), {code:'ESRCH'});
      } finally { await pending; }
    } finally {
      await harness.close(bg);
    }
  } finally {
    await server.close(bg);
  }
}));
