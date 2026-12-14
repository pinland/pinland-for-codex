import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';

const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const localDayStart = now => new Date(now).setHours(0, 0, 0, 0);
const modelName = value => typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= 128
  && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : undefined;
const maximumModels = 12;
const transcriptWindowBytes = 1_048_576;
const contextRecordTypes = /"(?:token_usage_record|turn_context|model_reroute|task_started|task_complete|turn_aborted)"/;
const usageRecordTypes = /"(?:token_usage_record|turn_context|model_reroute|item_completed|task_started|task_complete|turn_aborted|error|function_call_output|custom_tool_call_output|user_message)"/;

// Only normalized quota numbers cross the Pinland bridge. No account tokens,
// email addresses or billing credentials leave the Codex process.
export function codexUsageReport(result, now = Date.now()) {
  // During an account refresh the Codex bucket can exist but still be empty.
  // Use a populated legacy snapshot in that case, never an unrelated model's quota.
  const candidates = [result?.rateLimitsByLimitId?.codex, result?.rateLimits];
  const windows = candidates.map(limits => ["primary", "secondary"].flatMap(id => {
      const value = limits?.[id];
      if (!Number.isFinite(value?.usedPercent) || value.usedPercent < 0) return [];
      return [{ id, usedPercent: value.usedPercent,
        ...(Number.isInteger(value.windowDurationMins) && value.windowDurationMins > 0
          && value.windowDurationMins <= 525_600 ? { durationMinutes: value.windowDurationMins } : {}),
        ...(Number.isFinite(value.resetsAt) && value.resetsAt > 0 ? { resetsAt: value.resetsAt } : {}) }];
    })).find(value => value.length) ?? [];
  return { schema_version: 1, provider: "codex", status: windows.length ? "available" : "unsupported",
    windows, updated_at: now / 1000 };
}

export class AccountUsageSync {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.nextAttemptAt = 0;
    this.failures = 0;
    this.generation = 0;
  }

  refresh(client, bridgeRequest, token, epoch) {
    if (client !== this.client || epoch !== this.epoch || token !== this.token) {
      this.client = client;
      this.epoch = epoch;
      this.token = token;
      this.generation++;
      this.pending = undefined;
      this.nextAttemptAt = 0;
      this.failures = 0;
    }
    if (this.pending || this.now() < this.nextAttemptAt) return;
    const generation = this.generation;
    this.pending = (async () => {
      let report;
      try {
        // This request runs independently of pin/history sync. Network-backed
        // account reads need more room than the local app-server requests.
        const result = await client.request("account/rateLimits/read", {}, 15_000);
        report = codexUsageReport(result, this.now());
      } catch (error) {
        // Never fail pin/history synchronization because billing is unavailable.
        report = { schema_version: 1, provider: "codex", status: "unavailable",
          windows: [], updated_at: this.now() / 1000, failure: usageFailureCode(error) };
      }
      // A replaced client/bridge may finish after its successor has recovered.
      if (generation !== this.generation) return;
      let delivered = false;
      try {
        const response = await bridgeRequest("/v1/usage", token, report);
        delivered = response?.status === undefined || response.status === 204;
      } catch { /* A bridge failure is not an account-read failure. */ }
      if (generation !== this.generation) return;
      const succeeded = delivered && report.status === "available";
      this.failures = succeeded ? 0 : this.failures + 1;
      const delay = succeeded ? 30_000 : Math.min(30_000, 5_000 * 2 ** Math.min(this.failures - 1, 3));
      this.nextAttemptAt = this.now() + delay;
    })().finally(() => {
      if (generation === this.generation) this.pending = undefined;
    });
    return this.pending;
  }
}

function summarizeUsage(requests, latencies) {
  let input = 0, output = 0, cacheInput = 0, cached = 0;
  const speed = { tokens: 0, milliseconds: 0, sample_count: 0 };
  for (const request of requests) {
    input += request.input;
    output += request.output;
    if (request.cached !== undefined) {
      cacheInput += request.input;
      cached += request.cached;
    }
    if (request.milliseconds !== undefined) {
      speed.tokens += request.output;
      speed.milliseconds += request.milliseconds;
      speed.sample_count++;
    }
  }
  if (![input, output, cacheInput, cached].every(Number.isSafeInteger)) return;
  const values = latencies.map(value => value.milliseconds).sort((a, b) => a - b);
  const timing = {};
  if (speed.sample_count) timing.output = speed;
  if (values.length) {
    timing.turn_latency = {
      median_ms: (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2,
      sample_count: values.length
    };
  }
  return { request_count: requests.length, input_tokens: input, output_tokens: output,
    ...(cacheInput > 0 ? { cached_input_tokens: cached, cache_eligible_input_tokens: cacheInput } : {}),
    ...(Object.keys(timing).length ? { timing } : {}) };
}

function projectTranscriptPerformance(lines, threadID, now, startsMidTranscript, earlierLines = []) {
  const start = localDayStart(now);
  const end = new Date(now).setHours(24, 0, 0, 0);
  const today = at => at >= start && at < end && at <= now + 60_000;
  let outputItems;
  let hasResponseBoundary = !startsMidTranscript;
  let activeTurnID;
  let missingModelContext = false;
  const seenResponses = new Set();
  const turns = new Map();
  const requests = [];

  for (const [index, line] of earlierLines.concat(lines).entries()) {
    const includesUsage = index >= earlierLines.length;
    const recordTypes = includesUsage ? usageRecordTypes : contextRecordTypes;
    if (!recordTypes.test(line.slice(0, 384))) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const payload = record?.payload;
    const event = ['event_msg', 'response_item'].includes(record?.type) ? payload?.type : record?.type;
    const turnID = typeof payload?.turn_id === 'string' ? payload.turn_id : undefined;
    const turn = turns.get(turnID);

    if (event === 'turn_context' && turnID) {
      const context = turn ?? {};
      context.model = modelName(payload.model);
      turns.set(turnID, context);
      continue;
    }
    if (event === 'model_reroute') {
      const context = turns.get(turnID ?? activeTurnID);
      const from = modelName(payload.from_model);
      const to = modelName(payload.to_model);
      if (from && to && context?.model === from) context.model = to;
      continue;
    }
    if (['task_started', 'task_complete', 'turn_aborted', 'error',
      'function_call_output', 'custom_tool_call_output', 'user_message'].includes(event)) {
      if (event === 'task_started' && turnID) {
        activeTurnID = turnID;
        turns.set(turnID, { ...turn, started: true });
      }
      if (activeTurnID === turnID && ['task_complete', 'turn_aborted'].includes(event)) activeTurnID = undefined;
      if (!includesUsage) continue;
      outputItems = undefined;
      hasResponseBoundary = true;
      if (event === 'task_complete' && turnID && today(Date.parse(record.timestamp))) {
        const latency = tokenCount(payload.time_to_first_token_ms);
        if (latency <= payload.duration_ms && latency <= 86_400_000) turns.set(turnID, { ...turn, latency });
      }
      continue;
    }
    if (includesUsage && hasResponseBoundary && event === 'item_completed' && ['Reasoning', 'AgentMessage'].includes(payload?.item?.type)) {
      const first = tokenCount(payload.started_at_ms);
      const last = tokenCount(payload.completed_at_ms);
      if (payload.thread_id !== threadID || typeof turnID !== 'string' || !(first > 0 && last >= first)) {
        outputItems = undefined;
        continue;
      }
      outputItems = outputItems?.turnID === turnID
        ? { turnID, first: Math.min(first, outputItems.first), last: Math.max(last, outputItems.last) }
        : { turnID, first, last };
      continue;
    }

    if (record?.type !== 'token_usage_record') continue;
    const items = outputItems;
    if (includesUsage) {
      outputItems = undefined;
      hasResponseBoundary = true;
    }
    if (payload?.thread_id !== threadID) continue;
    const responseID = payload.response_id;
    if (typeof responseID !== 'string' || !responseID || seenResponses.has(responseID)) continue;
    const at = Date.parse(record.timestamp);
    const input = tokenCount(payload.usage?.input_tokens);
    const output = tokenCount(payload.usage?.output_tokens);
    if (!Number.isFinite(at) || input === undefined || output === undefined) continue;
    const model = modelName(payload.model) ?? turn?.model;
    const isToday = today(at);
    if (turnID && !turn?.hasResponse) {
      const context = { ...turn, hasResponse: true };
      if (includesUsage && isToday) context.firstDailyResponse = { model };
      turns.set(turnID, context);
    }
    if (!includesUsage) continue;
    seenResponses.add(responseID);
    if (!isToday) continue;
    if (turnID && !model) missingModelContext = true;
    const cached = tokenCount(payload.usage?.cached_input_tokens);
    const request = { model, input, output, cached: cached <= input ? cached : undefined };
    const milliseconds = at - items?.first;
    // Use the first streamed item through usage settlement for this response.
    if (items && items.turnID === turnID && at >= items.last && milliseconds > 200 && milliseconds <= 1_800_000
        && output >= 20 && output * 1_000 / milliseconds <= 3_000) request.milliseconds = milliseconds;
    requests.push(request);
  }

  if (!requests.length) return;
  const completedTurns = [...turns.values()].filter(turn => turn.firstDailyResponse && turn.latency !== undefined);
  const latencies = completedTurns.filter(turn => turn.started)
    .map(turn => ({ model: turn.firstDailyResponse.model, milliseconds: turn.latency }));
  const total = summarizeUsage(requests, latencies);
  if (!total) return;
  const grouped = new Map();
  // Keep the most recently observed models within the bridge's payload limit.
  for (const request of requests.toReversed()) {
    if (!request.model) continue;
    if (!grouped.has(request.model)) {
      if (grouped.size === maximumModels) continue;
      grouped.set(request.model, []);
    }
    grouped.get(request.model).push(request);
  }
  const models = Object.fromEntries([...grouped].map(([model, samples]) =>
    [model, summarizeUsage(samples, latencies.filter(latency => latency.model === model))]));
  const report = { schema_version: 1, provider: 'codex', session_id: threadID,
    sample_id: 'pinned-day-usage', updated_at: now / 1000, pinned_day: { started_at: start / 1000, total, models } };
  return { report, needsEarlierContext: missingModelContext || completedTurns.some(turn => !turn.started) };
}

// The public thread/read metadata can name the current transcript. Only use
// this exact file for the selected native pin and read its bounded tail.
export async function pinnedTranscriptPerformance(thread, threadID, now = Date.now()) {
  const file = thread?.path;
  if (thread?.id !== threadID || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(threadID)
      || typeof file !== 'string' || !isAbsolute(file)) return;
  const name = basename(file);
  if (!name.startsWith('rollout-') || !name.endsWith(`-${threadID}.jsonl`)) return;

  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size) return;
    const { size } = stat;
    const buffer = Buffer.alloc(Math.min(transcriptWindowBytes, size));
    const start = size - buffer.length;
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const tail = buffer.subarray(0, bytesRead);
    const lines = tail.toString('utf8').split('\n');
    lines.pop(); // An in-progress final write carries no settled counters.
    if (start) lines.shift();
    const projection = projectTranscriptPerformance(lines, threadID, now, start > 0);
    if (!start || !projection?.needsEarlierContext) return projection?.report;

    // Recover the turn's start, model, and first-response boundary from one
    // earlier window. Only responses from the tail contribute to the totals.
    const earlierStart = Math.max(0, start - transcriptWindowBytes);
    const earlier = Buffer.alloc(start - earlierStart);
    const { bytesRead: earlierBytes } = await handle.read(earlier, 0, earlier.length, earlierStart);
    if (earlierBytes !== earlier.length) return projection.report;
    const firstLine = tail.subarray(0, tail.indexOf(10) + 1);
    const earlierLines = Buffer.concat([earlier, firstLine]).toString('utf8').split('\n');
    earlierLines.pop();
    if (earlierStart) earlierLines.shift();
    return projectTranscriptPerformance(lines, threadID, now, true, earlierLines)?.report ?? projection.report;
  } finally { await handle.close(); }
}

export class PinnedThreadUsageSync {
  constructor({ now = Date.now } = {}) { this.now = now; }

  refresh(client, bridgeRequest, token, epoch, threads, enabled) {
    const latest = enabled ? threads.reduce((current, thread) => !current
      || (thread.updated_at_ms ?? 0) > (current.updated_at_ms ?? 0) ? thread : current, undefined) : undefined;
    const threadID = latest?.session_id;
    const day = localDayStart(this.now());
    if (this.current?.client !== client || this.current?.token !== token || this.current?.epoch !== epoch
        || this.current?.threadID !== threadID || this.current?.day !== day) {
      this.current = { client, token, epoch, threadID, day };
      this.nextAttemptAt = 0;
    }
    if (!threadID || this.pending || this.now() < this.nextAttemptAt) return;
    const observation = this.current;
    this.nextAttemptAt = this.now() + 60_000;
    this.pending = (async () => {
      try {
        const result = await client.request("thread/read", { threadId: threadID, includeTurns: false }, 3_500);
        if (this.current !== observation) return;
        const report = await pinnedTranscriptPerformance(result?.thread, threadID, this.now());
        if (report && this.current === observation) await bridgeRequest("/v1/performance", token, report);
      } catch { /* Missing or replaced transcripts leave the last observation to expire. */ }
    })().finally(() => { this.pending = undefined; });
    return this.pending;
  }
}

export function usageFailureCode(error) {
  if (error?.code === -32601) return "api_unsupported";
  const message = String(error?.message ?? "");
  if (/timed out|timeout/i.test(message)) return "read_timeout";
  if (/not (?:logged|signed) in|unauthori[sz]ed|authentication required/i.test(message)) return "login_required";
  return "read_failed";
}
