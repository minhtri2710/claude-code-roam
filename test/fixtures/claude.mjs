#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (event) => console.log(JSON.stringify(event));
const log = (event) => appendFileSync(process.env.ROAM_CLAUDE_TEST_LOG, `${JSON.stringify(event)}\n`);
if (process.argv[2] === 'auth') {
  send({loggedIn:true, authMethod:'oauth_token', apiProvider:'firstParty'});
  process.exit(0);
}
const args = process.argv;
const option = (name) => args[args.indexOf(name) + 1];
if (!args.includes('-p') || option('--tools') !== '' || !args.includes('--strict-mcp-config') || option('--permission-mode') !== 'dontAsk') process.exit(3);
const inventory = JSON.parse(option('--mcp-config')).mcpServers.pi;
const request = (method, params) => JSON.parse(execFileSync(inventory.command, inventory.args, {
  input: JSON.stringify({jsonrpc:'2.0', id:1, method, params}) + '\n', encoding:'utf8', env:{...process.env,...inventory.env},
})).result;
const usage = {input_tokens:3, output_tokens:1};
for await (const line of createInterface({input:process.stdin})) {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{models:[
      {value:'haiku',resolvedModel:'claude-haiku-4-5-20251001',displayName:'Haiku',description:'Haiku 4.5'},
      {value:'claude-nova-9[1m]',resolvedModel:'claude-nova-9',displayName:'Nova',description:'Nova 9 with 1M context'},
    ]}}});
    continue;
  }
  if (frame.type !== 'user') continue;
  const ids = {user_message_uuids:[frame.uuid]};
  if (frame.shouldQuery === false) { send({type:'result',num_turns:0,...ids}); continue; }
  const blocks = frame.message.content;
  const payload = JSON.stringify(blocks);
  let block = {type:'text',text:'ROAM_FIXTURE_OK'};
  if (payload.includes('tool_result')) {
    log({toolResult:payload.includes('ROAM_TOOL_OK')});
    block.text = 'ROAM_TOOL_ROUNDTRIP_OK';
  } else if (payload.includes('ROAM_TOOL_TEST')) {
    const manifest = request('tools/list').tools;
    const tool = manifest.find((tool) => tool.name === 'codemode');
    if (!tool) throw Error('Roam did not publish its Code Mode tool');
    const denied = request('tools/call', {name:tool.name,arguments:{code:'return "MUST_NOT_RUN";'}});
    if (!denied?.isError) throw Error('Claude-side tool stub allowed execution');
    log({inert:true,model:option('--model')});
    block = {type:'tool_use',id:'toolu_roamtest',name:`mcp__pi__${tool.name}`,input:{code:'return "ROAM_TOOL_OK";'}};

  }
  const message = {id:'msg_fixture',role:'assistant',usage,content:[]};
  const stream = (event) => send({type:'stream_event',event});
  stream({type:'message_start',message});
  const isTool = block.type === 'tool_use';
  stream({type:'content_block_start',index:0,content_block:isTool?{...block,input:{}}:{type:'text',text:''}});
  stream({type:'content_block_delta',index:0,delta:isTool?{type:'input_json_delta',partial_json:JSON.stringify(block.input)}:{type:'text_delta',text:block.text}});
  if (payload.includes('ROAM_STOP_TEST')) {
    log({stopPid:process.pid});
    await new Promise((resolve) => setInterval(resolve, 90000));
  }
  stream({type:'content_block_stop',index:0});
  const stop_reason = isTool ? 'tool_use' : 'end_turn';
  stream({type:'message_delta',delta:{stop_reason},usage});
  stream({type:'message_stop'});
  send({type:'assistant',message:{...message,content:[block],stop_reason}});
  send({type:'result',subtype:isTool?'error_max_turns':'success',is_error:isTool,usage,...ids});
}
