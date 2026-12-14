import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, appendFile, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { CodexDailyUsageCollector, CodexDailyUsageSync } from "./daily-usage.mjs";

const midnight = new Date(2025, 10, 4).getTime();
const now = midnight + 60_000;
const iso = offset => new Date(midnight + offset).toISOString();
const record = (offset, type, payload) => ({ timestamp: iso(offset), type, payload });
const event = (offset, type, payload = {}) => record(offset, "event_msg", { type, ...payload });
const usage = (input, cached, output) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output });
const response = (offset, thread, id, delta, total = delta) =>
  record(offset, "token_usage_record", { thread_id: thread, response_id: id, usage: delta, thread_token_usage: total });
const legacy = (offset, delta, total = delta) =>
  event(offset, "token_count", { info: { last_token_usage: delta, total_token_usage: total } });
const meta = (id, extra = {}) => record(-1_000, "session_meta", { id, ...extra });
const model = (offset, name) => record(offset, "turn_context", { model: name });
const text = (...records) => records.map(row => JSON.stringify(row) + "\n").join("");

async function directories(t) {
  const home = await mkdtemp(join(tmpdir(), "pinland-codex-usage-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  await Promise.all(["sessions/nested", "archived_sessions"].map(name => mkdir(join(home, name), { recursive: true })));
  return home;
}

test("today includes unpinned sessions and archives, with request TTFT and dual-write deduplication", async t => {
  const home = await directories(t);
  const active = join(home, "sessions", "nested", "rollout-main.jsonl");
  const archived = join(home, "archived_sessions", "rollout-old.jsonl");
  const first = usage(300, 240, 100), second = usage(100, 30, 40), combined = usage(400, 270, 140);
  const main = text(meta("active"), model(0, "first-model"),
    response(-100, "active", "yesterday", usage(9_000, 5_000, 60)),
    event(1_000, "task_started"),
    event(4_000, "item_completed", { item: { type: "Reasoning", summary: "private".repeat(25_000) },
      started_at_ms: midnight + 2_000 }),
    response(5_000, "active", "response-one", first),
    legacy(5_005, first),
    record(5_500, "response_item", { type: "function_call_output", output: "private" }),
    event(6_000, "item_completed", { item: { type: "AgentMessage", text: "private" }, started_at_ms: midnight + 5_800 }),
    meta("embedded"),
    response(6_800, "active", "response-two", second, combined),
    event(6_900, "task_complete", { time_to_first_token_ms: 5_000 }));
  const old = usage(200, 20, 60);
  await Promise.all([
    writeFile(active, main),
    writeFile(archived, text(meta("archive"), model(7_000, "second-model"), event(8_000, "task_started"),
      legacy(10_000, old), response(10_001, "archive", "legacy-first", old), legacy(10_002, old))),
    writeFile(join(home, "archived_sessions", "rollout-mirror.jsonl"), main),
    writeFile(join(home, "rollout-external.jsonl"), text(meta("other"), response(10_000, "other", "outside", old))),
    writeFile(join(home, "sessions", "auth.json"), text(response(10_000, "other", "outside", old)))
  ]);
  await symlink(join(home, "rollout-external.jsonl"), join(home, "sessions", "rollout-link.jsonl"));
  const report = await new CodexDailyUsageCollector(home).collect(now);
  assert.equal(report.started_at, midnight / 1_000);
  assert.deepEqual(report.total, {
    request_count: 3, input_tokens: 600, cached_input_tokens: 290, output_tokens: 200,
    timing: { output: { tokens: 200, milliseconds: 6_000, sample_count: 3 },
      request_latency: { median_ms: 650, sample_count: 2 } }
  });
  assert.equal(report.models["first-model"].request_count, 2);
  assert.equal(report.models["second-model"].timing.request_latency, undefined);
  assert.doesNotMatch(JSON.stringify(report), /private|response-one|legacy-first|outside/);
});

test("incremental reads complete an appended record, detect a replaced file, and roll over at local midnight", async t => {
  const home = await directories(t);
  const active = join(home, "sessions", "rollout-incremental.jsonl");
  const delta = usage(100, 50, 25);
  const rest = text(response(2_000, "a", "response-a", delta));
  const reader = new CodexDailyUsageCollector(home);
  await writeFile(active, text(meta("a"), model(0, "model"), event(1_000, "task_started")) + rest.slice(0, -4));
  assert.equal((await reader.collect(now)).total.request_count, 0);
  await appendFile(active, rest.slice(-4));
  assert.equal((await reader.collect(now)).total.timing.output.milliseconds, 1_000);
  await writeFile(active + ".new", text(meta("b"), response(3_000, "b", "replacement", usage(250, 0, 25))));
  await rename(active + ".new", active);
  const replaced = await reader.collect(now);
  assert.equal(replaced.total.request_count, 1);
  assert.equal(replaced.total.input_tokens, 250);
  assert.equal(replaced.total.timing, undefined);
  const tomorrow = new Date(midnight);
  tomorrow.setDate(tomorrow.getDate() + 1);
  assert.equal((await reader.collect(tomorrow.getTime())).total.request_count, 0);
});

test("a compressed legacy rollout and its uncompressed page count once", { skip: !zlib.zstdCompressSync }, async t => {
  const home = await directories(t);
  const page = text(meta("paged", { history_base: { ordinal: 40 } }), model(1, "archive-model"),
    legacy(5_000, usage(120, 30, 20)));
  await Promise.all([
    writeFile(join(home, "sessions", "rollout-page.jsonl"), page),
    writeFile(join(home, "archived_sessions", "rollout-page.jsonl.zst"), zlib.zstdCompressSync(Buffer.from(page))),
    writeFile(join(home, "archived_sessions", "rollout-next.jsonl.zst"), zlib.zstdCompressSync(Buffer.from(
      text(meta("paged", { history_base: { ordinal: 50 } }), legacy(6_000, usage(60, 10, 10))).trimEnd())))
  ]);
  const report = await new CodexDailyUsageCollector(home).collect(now);
  assert.deepEqual(report.total, { request_count: 2, input_tokens: 180, cached_input_tokens: 40, output_tokens: 30 });
});

test("daily usage reads only with consent and drops an in-flight scan on withdrawal", async () => {
  let release, abort, reads = 0;
  const sync = new CodexDailyUsageSync({ now: () => now, collector: () => ({
    collect(at, signal) {
      reads++;
      abort = signal;
      return new Promise(resolve => { release = resolve; });
    }
  }) });
  const calls = [];
  const send = async (...args) => { calls.push(args); return { status: 204 }; };
  await sync.refresh(send, "token", "epoch", false);
  assert.equal(reads, 0);
  const first = sync.refresh(send, "token", "epoch", true);
  sync.refresh(send, "token", "epoch", false);
  assert.equal(abort.aborted, true);
  release({ total: 1 });
  await first;
  assert.deepEqual(calls, []);
  const second = sync.refresh(send, "token", "epoch", true);
  release({ total: 2 });
  await second;
  assert.deepEqual(calls, [["/v1/codex-day-usage", "token", { total: 2 }]]);
});
