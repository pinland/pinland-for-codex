import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {codexUsageReport, AccountUsageSync, pinnedTranscriptPerformance,
  PinnedThreadUsageSync, usageFailureCode} from './account-usage.mjs';

test('pinned thread reads require opt-in and a response for a superseded selection is ignored', async () => {
  const reads = [], deliveries = [];
  const resolve = new Map();
  const client = { request: (method, {threadId}) => {
    reads.push([method, threadId]);
    return new Promise(done => resolve.set(threadId, done));
  } };
  const sync = new PinnedThreadUsageSync();
  const send = async (...args) => deliveries.push(args);
  const pins = [{session_id: 'older', updated_at_ms: 1}, {session_id: 'newer', updated_at_ms: 2}];
  await sync.refresh(client, send, 'token', 'epoch', pins, false);
  assert.deepEqual(reads, []);
  const first = sync.refresh(client, send, 'token', 'epoch', pins, true);
  sync.refresh(client, send, 'token', 'epoch', pins.slice(0, 1), true);
  resolve.get('newer')({});
  await first;
  assert.deepEqual(deliveries, []);
  const second = sync.refresh(client, send, 'token', 'epoch', pins.slice(0, 1), true);
  resolve.get('older')({});
  await second;
  assert.deepEqual(reads, [['thread/read', 'newer'], ['thread/read', 'older']]);
  assert.deepEqual(deliveries, []);
});

test('the native pinned transcript supplies daily counts, and symlinks are refused', async t => {
  const pinned = '18c16f3c-4af0-4232-af8a-620da9136400';
  const temp = await mkdtemp(join(tmpdir(), 'pinland-codex-usage-'));
  t.after(() => rm(temp, {recursive:true, force:true}));
  const path = join(temp, `rollout-test-${pinned}.jsonl`);
  const link = join(temp, `rollout-link-${pinned}.jsonl`);
  let now = new Date(2026, 10, 24, 23, 59, 55).getTime();
  const timestamp = new Date(now).toISOString();
  const counts = {input_tokens:1000, output_tokens:120, cached_input_tokens:800};
  const entries = [
    {timestamp,type:'token_usage_record',payload:{thread_id:pinned,response_id:'one',usage:counts}},
    {timestamp,type:'token_usage_record',payload:{thread_id:'other',response_id:'two',usage:counts}},
    {type:'event_msg', payload:{type:'token_count', info:null}},
    {type:'response_item', payload:{type:'message', content:'private token_count text'}},
  ];
  await writeFile(path, entries.map(value=>JSON.stringify(value)).join('\n')+'\n{"type":"token_usage_record"');
  await symlink(path, link);
  const reports = [];
  const calls = [];
  let sourcePath = path;
  const client = {request:async (method, args)=>{
    calls.push([method, args]);
    return {thread:{id:pinned, path:sourcePath}};
  }};
  const sync = new PinnedThreadUsageSync({now: () => now});
  const publish = async (_, __, report) => reports.push(report);
  const threads = [{session_id:pinned, updated_at_ms:1}];
  await sync.refresh(client, publish, 'token', 'epoch', threads, true);
  assert.deepEqual(calls, [['thread/read', {threadId:pinned, includeTurns:false}]]);
  const day = new Date(now).setHours(0, 0, 0, 0) / 1000;
  assert.deepEqual(reports[0].pinned_day, {started_at:day,models:{},total:{
    request_count:1,input_tokens:1000,output_tokens:120,cached_input_tokens:800,cache_eligible_input_tokens:1000
  }});
  assert.equal(JSON.stringify(reports).includes('private'),false);
  now += 6_000;
  await sync.refresh(client, publish, 'token', 'epoch', threads, true);
  assert.equal(calls.length,2, 'midnight refresh bypasses the normal retry interval');
  assert.equal(reports.length,1, 'yesterday cannot reappear as a cumulative report');
  now -= 6_000;
  sourcePath = link;
  await sync.refresh(client, publish, 'token', 'new-epoch', threads, true);
  assert.equal(reports.length,1);
});

test('model context crossing the tail boundary restores attribution and keeps the same usage samples', async t => {
  const pinned = '18c16f3c-4af0-4232-af8a-620da9136400';
  const temp = await mkdtemp(join(tmpdir(), 'pinland-codex-context-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const path = join(temp, `rollout-context-${pinned}.jsonl`);
  const start = new Date(2026, 10, 24).getTime();
  const row = (at, type, payload) => ({timestamp: new Date(start + at).toISOString(), type, payload});
  const event = (at, type, payload) => row(at, 'event_msg', {type, ...payload});
  const usage = (at, response_id, turn_id, output_tokens) => row(at, 'token_usage_record', {
    thread_id: pinned, response_id, turn_id, usage: {input_tokens: 1_000, output_tokens, cached_input_tokens: 800}
  });
  const rows = [
    usage(0, 'before-tail', 'earlier-turn', 10_000),
    event(200, 'task_started', {turn_id: 'sampled-turn'}),
    row(250, 'turn_context', {turn_id: 'sampled-turn', model: 'original-model', fixture: 'x'.repeat(1_048_576)}),
    event(300, 'model_reroute', {from_model: 'original-model', to_model: 'actual-model'}),
    row(400, 'response_item', {type: 'function_call_output'}),
    event(1900, 'item_completed', {thread_id: pinned, turn_id: 'sampled-turn',
      item: {type: 'AgentMessage'}, started_at_ms: start + 1000, completed_at_ms: start + 1900}),
    usage(2000, 'sampled-response', 'sampled-turn', 120),
    event(2100, 'task_complete', {turn_id: 'sampled-turn', time_to_first_token_ms: 800, duration_ms: 1900}),
  ];
  await writeFile(path, rows.map(value => JSON.stringify(value)).join('\n') + '\n');

  const {pinned_day: {total, models}} = await pinnedTranscriptPerformance({id: pinned, path}, pinned, start + 10_000);
  assert.deepEqual(total, {request_count: 1, input_tokens: 1000, output_tokens: 120,
    cached_input_tokens: 800, cache_eligible_input_tokens: 1000,
    timing: {output: {tokens: 120, milliseconds: 1000, sample_count: 1},
      turn_latency: {median_ms: 800, sample_count: 1}}
  });
  assert.deepEqual(models, {'actual-model': total});

  const withKnownModel = [
    ...rows.slice(0, 2),
    row(225, 'response_item', {type: 'message', fixture: 'x'.repeat(1_048_576)}),
    row(250, 'turn_context', {turn_id: 'sampled-turn', model: 'actual-model'}),
    ...rows.slice(4),
  ];
  await writeFile(path, withKnownModel.map(value => JSON.stringify(value)).join('\n') + '\n');
  const recovered = await pinnedTranscriptPerformance({id: pinned, path}, pinned, start + 10_000);
  assert.deepEqual(recovered.pinned_day.total, total, 'turn context is needed even when the model is already known');

  withKnownModel.splice(2, 0, usage(220, 'earlier-response-of-same-turn', 'sampled-turn', 8_000));
  await writeFile(path, withKnownModel.map(value => JSON.stringify(value)).join('\n') + '\n');
  const partial = await pinnedTranscriptPerformance({id: pinned, path}, pinned, start + 10_000);
  assert.equal(partial.pinned_day.total.request_count, 1);
  assert.equal(partial.pinned_day.total.timing.turn_latency, undefined, 'the first response must be in the sampled batch');
});

test('Codex projects today and each attributed model from the same settled requests', async t => {
  const pinned = '18c16f3c-4af0-4232-af8a-620da9136400';
  const temp = await mkdtemp(join(tmpdir(), 'pinland-codex-timing-'));
  t.after(() => rm(temp, {recursive:true, force:true}));
  const path = join(temp, `rollout-timing-${pinned}.jsonl`);
  const start = new Date(2026, 10, 24).getTime();
  const record = (at, type, payload) => ({timestamp: new Date(start + at).toISOString(), type, payload});
  const event = (at, type, fields) => record(at, 'event_msg', {type, ...fields});
  const item = (at, since, type, turn = 'one') => event(at, 'item_completed', {thread_id:pinned, turn_id:turn,
    item:{type, content:'private'}, started_at_ms:start + since, completed_at_ms:start + at});
  const usage = (at, id, tokens, turn = 'one', cache = 800) => record(at, 'token_usage_record', {thread_id:pinned, turn_id:turn,
    response_id:id, usage:{input_tokens:1_000,output_tokens:tokens,cached_input_tokens:cache},
    thread_token_usage:{input_tokens:400_000,cached_input_tokens:200_000,output_tokens:56_000}});
  const context = (at, turn_id, model) => record(at, 'turn_context', {turn_id, model});
  const rows = [
    event(-3000, 'task_started', {turn_id:'cross-midnight'}), context(-2900, 'cross-midnight', 'model-c'),
    usage(-1, 'yesterday', 7_000, 'cross-midnight'),
    usage(0, 'exact-midnight', 50, 'cross-midnight'),
    event(1, 'task_complete', {turn_id:'cross-midnight', time_to_first_token_ms:2500, duration_ms:3001}),
    event(2, 'task_started', {turn_id:'one'}), context(10, 'one', 'model-a'),
    item(1600, 1000, 'Reasoning'), item(2800, 1800, 'AgentMessage'), usage(3000, 'first', 200),
    event(3050, 'token_count', {info:{total_token_usage:{input_tokens:4000,cached_input_tokens:2000,output_tokens:5000}}}),
    item(4900, 4000, 'Reasoning'), event(4950, 'model_reroute', {from_model:'model-a',to_model:'model-b'}),
    usage(5000, 'second', 400), usage(5010, 'second', 400),
    item(5700, 5500, 'AgentMessage'),
    record(6000, 'response_item', {type:'function_call_output'}), // start of a different request
    usage(7200, 'unmatched', 100, 'one', null),
    event(7300, 'task_complete', {turn_id:'one', time_to_first_token_ms:600, duration_ms:7300}),
    event(7500, 'task_started', {turn_id:'two'}), context(7600, 'two', 'model-b'),
    item(8000, 7800, 'AgentMessage', 'other-turn'),
    usage(9000, 'wrong-turn', 100, 'two'),
    event(9500, 'task_complete', {turn_id:'two', time_to_first_token_ms:1000, duration_ms:2000}),
  ];
  await writeFile(path, rows.map(value=>JSON.stringify(value)).join('\n')+'\n');
  const value = await pinnedTranscriptPerformance({id:pinned, path}, pinned, start + 10_000);
  const {total, models} = value.pinned_day;
  assert.deepEqual(total, {request_count:5,input_tokens:5000,output_tokens:850,
    cached_input_tokens:3200,cache_eligible_input_tokens:4000,timing:{
      output:{tokens:600, milliseconds:3000, sample_count:2},
      turn_latency:{median_ms:800, sample_count:2}
    }
  });
  assert.equal(models['model-a'].request_count, 1);
  assert.equal(models['model-b'].request_count, 3);
  assert.equal(models['model-c'].request_count, 1);
  assert.equal(models['model-c'].timing, undefined, 'the first response settled the previous day');
  assert.equal(models['model-b'].cache_eligible_input_tokens, 2000);
  assert.deepEqual(models['model-a'].timing, {output:{tokens:200,milliseconds:2000,sample_count:1},
    turn_latency:{median_ms:600,sample_count:1}});
  assert.deepEqual(models['model-b'].timing, {output:{tokens:400,milliseconds:1000,sample_count:1},
    turn_latency:{median_ms:1000,sample_count:1}});
  assert.equal(JSON.stringify(value).includes('private'),false);
  const nextDay = new Date(start).setDate(new Date(start).getDate() + 1);
  assert.equal(await pinnedTranscriptPerformance({id:pinned,path}, pinned, nextDay), undefined);
});

test('prefers the Codex bucket; preserves windows, resets, and zero', () => {
  const result = codexUsageReport({rateLimits:{primary:{usedPercent:99}},rateLimitsByLimitId:{codex:{
    primary:{usedPercent:0,windowDurationMins:300,resetsAt:1800000000},
    secondary:{usedPercent:25,windowDurationMins:10080,resetsAt:1800500000}}}}, 1700000000000);
  assert.equal(result.windows[0].usedPercent,0);
  assert.equal(result.windows[1].durationMinutes,10080);
  assert.equal(result.windows[0].resetsAt,1800000000);
  assert.equal(result.status,'available');
});

test('missing, null, malformed and token-only data never become zero usage', () => {
  for(const value of [null, {}, {rateLimits:{primary:null}}, {rateLimits:{primary:{usedPercent:'50'}}},
    {totalTokens:10000}, {rateLimits:{primary:{usedPercent:-1}}}]) {
    assert.equal(codexUsageReport(value).status,'unsupported');
    assert.deepEqual(codexUsageReport(value).windows,[]);
  }
});

test('Plus preserves the 5-hour and weekly quotas independently, including a fully exhausted short window', () => {
  for (const usedPercent of [0, 45, 100]) {
    const report = codexUsageReport({rateLimitsByLimitId: {codex: {planType: 'plus',
      primary: {usedPercent, windowDurationMins: 300, resetsAt: 1800003600},
      secondary: {usedPercent: 30, windowDurationMins: 10080, resetsAt: 1800086400}}}}, 1800000000000);
    assert.equal(report.status, 'available');
    assert.deepEqual(report.windows, [
      {id: 'primary', usedPercent, durationMinutes: 300, resetsAt: 1800003600},
      {id: 'secondary', usedPercent: 30, durationMinutes: 10080, resetsAt: 1800086400}]);
  }
});

test('Pro without a short window does not invent one or restore a stale legacy 5-hour window', () => {
  const report = codexUsageReport({
    rateLimits: {primary: {usedPercent: 90, windowDurationMins: 300}},
    rateLimitsByLimitId: {codex: {planType: 'pro', primary: null,
      secondary: {usedPercent: 25, windowDurationMins: 10080, resetsAt: 1800086400}}}}, 1800000000000);
  assert.deepEqual(report.windows, [
    {id: 'secondary', usedPercent: 25, durationMinutes: 10080, resetsAt: 1800086400}]);
});

test('an empty or malformed Codex bucket falls back to a populated legacy snapshot', () => {
  for (const codex of [{}, {primary:null}, {primary:{usedPercent:'20'}}]) {
    const report=codexUsageReport({rateLimitsByLimitId:{codex},rateLimits:{primary:{usedPercent:35}}});
    assert.equal(report.status,'available');
    assert.equal(report.windows[0].usedPercent,35);
  }
  assert.equal(codexUsageReport({rateLimitsByLimitId:{other:{primary:{usedPercent:5}}}}).status,'unsupported');
  const report=codexUsageReport({rateLimits:{primary:{usedPercent:35,windowDurationMins:525601}}});
  assert.equal(report.windows[0].durationMinutes,undefined);
});

test('transient failures retry after 5/10/20/30 seconds and recovery restores normal polling', async () => {
  let now=100000, reads=0, fail=true;
  const sync=new AccountUsageSync({now:()=>now});
  const client={request:async(method,params,timeout)=>{
    assert.equal(timeout,15000); reads++;
    if(fail) throw Error('request timed out');
    return {rateLimits:{primary:{usedPercent:40}}};
  }};
  const bridge=async()=>({status:204});
  for(const delay of [5000,10000,20000,30000]) {
    const previousReads=reads;
    const pending=sync.refresh(client,bridge,'test','epoch');
    sync.refresh(client,bridge,'test','epoch');
    await pending;
    assert.equal(reads,previousReads+1,'concurrent triggers share one request');
    now+=delay-1;
    await sync.refresh(client,bridge,'test','epoch');
    assert.equal(reads,previousReads+1,'backoff must not poll early');
    now++;
  }
  fail=false;
  await sync.refresh(client,bridge,'test','epoch');
  assert.equal(sync.failures,0);
  const recoveredReads=reads;
  now+=29999;
  await sync.refresh(client,bridge,'test','epoch');
  assert.equal(reads,recoveredReads);
  now++;
  await sync.refresh(client,bridge,'test','epoch');
  assert.equal(reads,recoveredReads+1);
});

test('an empty successful response retries promptly instead of waiting for the regular poll', async () => {
  let now=100000, reads=0;
  const sync=new AccountUsageSync({now:()=>now});
  const client={request:async()=>{reads++;return {}}};
  await sync.refresh(client,async()=>({status:204}),'test','epoch');
  now+=5000;
  await sync.refresh(client,async()=>({status:204}),'test','epoch');
  assert.equal(reads,2);
});

test('a replaced app-server refreshes immediately and late failures cannot overwrite recovery', async () => {
  const sync=new AccountUsageSync(); const reports=[];
  let rejectOld,resolveNew;
  const oldClient={request:()=>new Promise((resolve,reject)=>{rejectOld=reject})};
  const newClient={request:()=>new Promise(resolve=>{resolveNew=resolve})};
  const bridge=async(route,token,body)=>{reports.push(body);return {status:204}};
  const oldPending=sync.refresh(oldClient,bridge,'test','epoch');
  const newPending=sync.refresh(newClient,bridge,'test','epoch');
  rejectOld(Error('Codex app-server exited'));
  await oldPending;
  assert.equal(sync.pending,newPending,'old completion must not clear the current request');
  assert.equal(reports.length,0);
  resolveNew({rateLimits:{primary:{usedPercent:10}}});
  await newPending;
  assert.equal(reports.length,1);
  assert.equal(reports[0].status,'available');
});

test('bridge delivery failures do not manufacture account failures and retry promptly', async () => {
  let now=100000,reads=0;
  const sync=new AccountUsageSync({now:()=>now}); const reports=[];
  const client={request:async()=>{reads++;return {rateLimits:{primary:{usedPercent:10}}}}};
  for(const mode of ['throw','unavailable']) {
    const bridge=async(route,token,body)=>{
      reports.push(body);
      if(mode==='throw') throw Error('bridge offline');
      return {status:503};
    };
    await sync.refresh(client,bridge,'test',mode);
    assert.equal(reports.at(-1).status,'available');
    assert.equal(sync.nextAttemptAt,now+5000);
  }
  assert.equal(reads,2);
  assert.equal(reports.length,2,'a transport error must not post a second unavailable report');
});

test('background poll is throttled, isolated from pin sync, and refreshed on app restart', async () => {
  const sync = new AccountUsageSync(); let reads=0; const reports=[];
  const client={request:async method=>{assert.equal(method,'account/rateLimits/read');reads++;throw Error('offline')}};
  const bridge=async(route,token,body)=>{assert.equal(route,'/v1/usage');reports.push(body)};
  sync.refresh(client,bridge,'test','epoch1'); await sync.pending;
  sync.refresh(client,bridge,'test','epoch1'); assert.equal(reads,1);
  sync.refresh(client,bridge,'test','epoch2'); await sync.pending;
  assert.equal(reads,2); assert.equal(reports[0].status,'unavailable');
});

test('usage failure diagnostics are allowlisted and never copy account errors', () => {
  assert.equal(usageFailureCode({code:-32601}), 'api_unsupported');
  assert.equal(usageFailureCode(Error('request timed out')), 'read_timeout');
  assert.equal(usageFailureCode(Error('not logged in, token=private')), 'login_required');
  assert.equal(usageFailureCode(Error('secret account details')), 'read_failed');
});
