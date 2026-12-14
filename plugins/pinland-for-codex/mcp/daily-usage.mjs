import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import zlib from "node:zlib";

const rolloutName = /^rollout-.*\.jsonl(?:\.zst)?$/;
const headerPattern = /^\s*\{\s*"timestamp"\s*:\s*"([^"]+)"\s*,\s*(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"([^"]+)"\s*,\s*"payload"\s*:\s*\{\s*(?:"type"\s*:\s*"([^"]+)")?/;
const relatedRecord = /"(?:session_meta|turn_context|token_usage_record|token_count|task_started|item_completed|user_message|function_call_output|custom_tool_call_output)"/;
const outputItem = /"item"\s*:\s*\{\s*"type"\s*:\s*"(?:Reasoning|AgentMessage)"/;
const itemStart = /"started_at_ms"\s*:\s*(\d+)\s*[,}]/;
const tokenKeys = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"];
const triggerEvents = new Set(["user_message", "function_call_output", "custom_tool_call_output"]);
const maxRecordPrefix = 65_536;
const maxTimingSuffix = 1_024;
const maxModels = 64;

function localDay(now) {
  return [new Date(now).setHours(0, 0, 0, 0), new Date(now).setHours(24, 0, 0, 0)];
}

function modelName(value) {
  return typeof value === "string" && value.trim() && Buffer.byteLength(value) <= 128
    && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : undefined;
}

function counts(value) {
  if (!value || typeof value !== "object") return;
  const counts = tokenKeys.map(key => value[key] ?? 0);
  if (counts.every(count => Number.isSafeInteger(count) && count >= 0)
      && counts[1] <= counts[0]) return counts;
}

function parseDate(value) {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return;
  const fraction = /\.(\d{3})(\d+)/.exec(value)?.[2];
  return milliseconds + (fraction ? Number("0." + fraction) : 0);
}

// Large output and tool records only need their type and, for streamed items,
// the timestamp at the end. No transcript text is retained by the collector.
async function* lines(stream, includeLastLine) {
  let prefix = Buffer.alloc(0), suffix = prefix, length = 0;
  for await (const chunk of stream) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const piece = chunk.subarray(start, end);
      if (!length) {
        prefix = piece.subarray(0, maxRecordPrefix);
        suffix = piece.subarray(-maxTimingSuffix);
      } else {
        if (prefix.length < maxRecordPrefix) {
          prefix = Buffer.concat([prefix, piece.subarray(0, maxRecordPrefix - prefix.length)]);
        }
        suffix = piece.length >= maxTimingSuffix ? piece.subarray(-maxTimingSuffix)
          : Buffer.concat([suffix.subarray(-maxTimingSuffix + piece.length), piece]).subarray(-maxTimingSuffix);
      }
      length += piece.length;
      if (newline < 0) break;
      yield { prefix, suffix, length, consumed: length + 1 };
      length = 0;
      start = end + 1;
    }
  }
  if (includeLastLine && length) yield { prefix, suffix, length, consumed: length };
}

class TranscriptUsage {
  constructor(previous) {
    if (previous) Object.assign(this, previous);
    this.events = previous ? [...previous.events] : [];
    this.responses = new Set(previous?.responses);
    this.pendingMirrors = previous ? [...previous.pendingMirrors] : [];
    this.offset = previous?.offset ?? 0;
  }

  read(line, day, limit) {
    this.offset += line.consumed;
    const header = line.prefix.toString("utf8", 0, 1_024);
    if (!relatedRecord.test(header)) return;

    const fast = headerPattern.exec(header);
    const type = fast?.[2], event = fast?.[3];
    if ((type === "response_item" || type === "event_msg") && triggerEvents.has(event)) {
      this.startRequest(fast[1]);
      return;
    }
    if (type === "event_msg" && event === "item_completed" && outputItem.test(header)) {
      this.observeOutput(Number(itemStart.exec(line.suffix.toString("utf8"))?.[1]));
      return;
    }

    let record;
    try { record = JSON.parse(line.prefix.toString("utf8")); }
    catch {
      if (type === "turn_context" || type === "session_meta") {
        const model = /"model"\s*:\s*"([^"\\]+)"/.exec(line.prefix.toString("utf8"))?.[1];
        this.model = modelName(model) ?? this.model;
      }
      return;
    }
    const payload = record?.payload;
    if (!payload || typeof payload !== "object") return;
    switch (record.type) {
      case "session_meta":
        // Resumed rollouts can embed another thread's metadata after their own.
        if (this.sessionID === undefined) {
          this.sessionID = typeof payload.id === "string" ? payload.id : undefined;
          this.parentID = typeof payload.forked_from_id === "string" ? payload.forked_from_id : undefined;
          this.page = JSON.stringify(payload.history_base ?? null);
        }
        this.model = modelName(payload.model) ?? this.model;
        break;
      case "turn_context":
        this.model = modelName(payload.model) ?? this.model;
        break;
      case "response_item":
      case "event_msg":
        if (triggerEvents.has(payload.type)) this.startRequest(record.timestamp);
        if (payload.type === "task_started") {
          this.pendingMirrors = [];
          this.lastLegacy = undefined;
          this.startRequest(record.timestamp);
        }
        if (payload.type === "item_completed" && ["Reasoning", "AgentMessage"].includes(payload.item?.type)) {
          this.observeOutput(payload.started_at_ms);
        }
        if (payload.type === "token_count") this.recordUsage(record, day, limit);
        break;
      case "token_usage_record":
        this.recordUsage(record, day, limit);
        break;
    }
  }

  startRequest(timestamp) {
    this.trigger = Math.trunc(parseDate(timestamp) ?? NaN);
    this.firstOutput = undefined;
  }

  observeOutput(timestamp) {
    if (Number.isSafeInteger(timestamp) && timestamp > 0
        && !(timestamp < this.trigger) && !(timestamp >= this.firstOutput)) this.firstOutput = timestamp;
  }

  recordUsage(record, day, limit) {
    const payload = record.payload;
    const modern = record.type === "token_usage_record";
    const delta = counts(modern ? payload.usage : payload.info?.last_token_usage);
    if (!delta) return;
    const total = counts(modern ? payload.thread_token_usage : payload.info?.total_token_usage);
    const totalKey = total?.join(",");
    const deltaKey = delta.join(",");
    const key = totalKey === undefined ? undefined : totalKey + ":" + deltaKey;
    const responseID = modern && typeof payload.response_id === "string" && payload.response_id
      ? payload.response_id : undefined;
    const timestamp = parseDate(record.timestamp);
    if (timestamp === undefined) return;
    const owned = !modern || !payload.thread_id || !this.sessionID || payload.thread_id === this.sessionID;

    if (modern) {
      if (responseID && this.responses.has(responseID)) return;
      if (responseID && timestamp >= day) this.responses.add(responseID);
      if (key && this.lastLegacy?.key === key) {
        if (this.lastLegacy.index !== undefined && responseID) {
          const index = this.lastLegacy.index;
          this.events[index] = { ...this.events[index], responseID };
        }
        this.lastLegacy = undefined;
        return;
      }
      this.pendingMirrors.push(deltaKey);
      if (!owned) return; // A fork can replay its parent's authoritative responses.
    } else {
      const mirror = this.pendingMirrors.indexOf(deltaKey);
      if (mirror !== -1) this.pendingMirrors.splice(mirror, 1);
      this.lastLegacy = { key };
      if (mirror !== -1 || (totalKey && totalKey === this.previousTotal)) {
        this.previousTotal = totalKey ?? this.previousTotal;
        return;
      }
    }
    this.previousTotal = totalKey ?? this.previousTotal;
    if (!delta.some(Boolean)) return;
    const first = this.firstOutput;
    const trigger = this.trigger;
    const generationMs = Math.round(timestamp - (first < timestamp ? first : trigger));
    const latencyMs = first < timestamp && first >= trigger ? first - trigger : undefined;
    this.trigger = this.firstOutput = undefined;
    if (timestamp < day || timestamp >= limit) return;
    if (!modern) this.lastLegacy.index = this.events.length;
    this.events.push({ timestamp, delta, key, responseID, model: this.model ?? modelName(payload.model), generationMs, latencyMs });
  }
}

async function* rolloutFiles(directory) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* rolloutFiles(path);
    else if (entry.isFile() && rolloutName.test(entry.name)) yield path;
  }
}

async function readTranscript(path, stat, previous, day, limit, signal) {
  const compressed = path.endsWith(".zst");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.size < stat.size) return;
    let append = !compressed && previous && previous.ino === stat.ino && previous.dev === stat.dev
      && previous.size < stat.size && previous.usage.offset <= stat.size;
    if (append && previous.guard.length) {
      const check = Buffer.alloc(previous.guard.length);
      await handle.read(check, 0, check.length, previous.usage.offset - check.length);
      append = check.equals(previous.guard);
    }
    const usage = new TranscriptUsage(append ? previous.usage : undefined);
    if (usage.offset < stat.size) {
      const stream = handle.createReadStream({ start: usage.offset, end: stat.size - 1, autoClose: false, signal });
      let data = stream;
      try {
        if (compressed) {
          if (!zlib.createZstdDecompress) throw new Error("codex_zstd_unavailable");
          data = zlib.createZstdDecompress();
          stream.on("error", error => data.destroy(error));
          stream.pipe(data);
        }
        for await (const line of lines(data, compressed)) usage.read(line, day, limit);
      } catch (error) {
        stream.destroy();
        throw error;
      } finally {
        if (data !== stream) data.destroy();
      }
    }
    const guard = Buffer.alloc(compressed ? 0 : Math.min(usage.offset, 512));
    if (guard.length) await handle.read(guard, 0, guard.length, usage.offset - guard.length);
    return { usage, guard, ino: stat.ino, dev: stat.dev, size: stat.size, mtime: stat.mtimeMs };
  } finally { await handle.close(); }
}

function summarize(events) {
  let input = 0, cached = 0, output = 0;
  let timedTokens = 0, timedMs = 0, timedCount = 0, latencyCount = 0;
  const buckets = new Map();
  for (const { delta, generationMs, latencyMs } of events) {
    input += delta[0];
    cached += delta[1];
    output += delta[2];
    if (delta[2] < 20 || !(generationMs > 200 && generationMs <= 1_800_000)
        || delta[2] / generationMs > 3) continue;
    timedTokens += delta[2];
    timedMs += generationMs;
    timedCount++;
    if (!(latencyMs >= 0 && latencyMs <= 120_000)) continue;
    const bucket = latencyMs < 50 ? 0 : 1 + Math.floor(Math.log(latencyMs / 50) / Math.log(1.05));
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
    latencyCount++;
  }
  const ordered = [...buckets].sort(([a], [b]) => a - b);
  function latencyAt(rank) {
    let before = 0;
    for (const [bucket, count] of ordered) {
      if (before + count >= rank) {
        const low = bucket === 0 ? 0 : 50 * 1.05 ** (bucket - 1);
        const high = 50 * 1.05 ** bucket;
        return low + (high - low) * (rank - before - 0.5) / count;
      }
      before += count;
    }
  }
  const median = latencyCount
    ? Math.round((latencyAt(Math.floor((latencyCount + 1) / 2)) + latencyAt(Math.floor((latencyCount + 2) / 2))) / 20) * 10
    : undefined;
  const timing = {
    ...(timedCount ? { output: { tokens: timedTokens, milliseconds: timedMs, sample_count: timedCount } } : {}),
    ...(latencyCount ? { request_latency: { median_ms: median, sample_count: latencyCount } } : {}),
  };
  return { request_count: events.length, input_tokens: input, cached_input_tokens: cached, output_tokens: output,
    ...(timedCount ? { timing } : {}) };
}

function uniqueEvents(files, latest) {
  const seenResponses = new Set(), seenLegacyPages = new Set(), seenPageKeys = new Map();
  const parentKeys = new Map();
  for (const { usage } of files.values()) {
    if (!usage.sessionID) continue;
    if (!parentKeys.has(usage.sessionID)) parentKeys.set(usage.sessionID, new Set());
    const keys = parentKeys.get(usage.sessionID);
    for (const event of usage.events) if (event.key) keys.add(event.key);
  }
  const ordered = [...files].sort(([, a], [, b]) =>
    b.usage.events.length - a.usage.events.length || b.mtime - a.mtime);
  const events = [];
  for (const [path, { usage }] of ordered) {
    const session = usage.sessionID ?? basename(path).replace(/\.zst$/, "");
    const page = session + ":" + (usage.page ?? "null");
    if (!usage.responses.size && seenLegacyPages.has(page)) continue;
    if (!usage.responses.size) seenLegacyPages.add(page);
    const parent = parentKeys.get(usage.parentID);
    let copiedPrefix = !!parent;
    for (const event of usage.events) {
      if (event.timestamp > latest) continue;
      if (copiedPrefix && !event.responseID && event.key && parent.has(event.key)) continue;
      copiedPrefix = false;
      const key = event.key && session + ":" + event.key;
      if (event.responseID && seenResponses.has(event.responseID)) continue;
      // A daily page and its archive may have different usage-record formats.
      const prior = key && seenPageKeys.get(key);
      if (prior && prior.path !== path && (!prior.id || !event.responseID)) continue;
      if (event.responseID) seenResponses.add(event.responseID);
      if (key) seenPageKeys.set(key, { path, id: event.responseID });
      events.push(event);
    }
  }
  return events;
}

export class CodexDailyUsageCollector {
  constructor(home = process.env.CODEX_HOME || join(homedir(), ".codex")) {
    this.home = isAbsolute(home) ? home : undefined;
    this.files = new Map();
  }

  async collect(now, signal) {
    const [day, end] = localDay(now);
    if (!this.home) throw new Error("codex_usage_directory");
    if (this.day !== day) this.files.clear();
    const files = new Map();
    for (const name of ["sessions", "archived_sessions"]) {
      const root = join(this.home, name);
      const stat = await lstat(root).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (!stat?.isDirectory()) continue; // Never traverse a linked log root.
      for await (const path of rolloutFiles(root)) {
        signal?.throwIfAborted();
        try {
          const current = await lstat(path);
          if (!current.isFile() || current.mtimeMs < day) continue;
          const previous = this.files.get(path);
          const unchanged = previous && current.dev === previous.dev && current.ino === previous.ino
            && current.size === previous.size && current.mtimeMs === previous.mtime;
          const entry = unchanged ? previous : await readTranscript(path, current, previous, day, end, signal);
          if (entry) files.set(path, entry);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    }
    signal?.throwIfAborted();
    this.files = files;
    this.day = day;
    const events = uniqueEvents(files, now + 60_000);
    const groups = new Map();
    for (const event of events) {
      if (!event.model) continue;
      if (!groups.has(event.model)) groups.set(event.model, []);
      groups.get(event.model).push(event);
    }
    const models = [...groups].sort(([, a], [, b]) => b.length - a.length).slice(0, maxModels);
    return { schema_version: 1, started_at: day / 1_000, updated_at: now / 1_000,
      total: summarize(events), models: Object.fromEntries(models.map(([name, batch]) => [name, summarize(batch)])) };
  }
}

export class CodexDailyUsageSync {
  constructor({ now = Date.now, collector = () => new CodexDailyUsageCollector() } = {}) {
    this.now = now;
    this.collector = collector;
  }

  refresh(request, token, epoch, enabled) {
    if (!enabled || this.current?.token !== token || this.current?.epoch !== epoch) {
      this.current?.abort.abort();
      this.current = enabled ? { token, epoch, abort: new AbortController(), reader: this.collector(), next: 0 } : undefined;
    }
    const current = this.current;
    if (!current || current.pending || this.now() < current.next) return;
    current.pending = (async () => {
      let delay = 15_000;
      try {
        const report = await current.reader.collect(this.now(), current.abort.signal);
        if (current === this.current) {
          const response = await request("/v1/codex-day-usage", token, report);
          delay = response?.status === 204 ? 30_000 : 5_000;
        }
      } catch { /* Unreadable files and revoked consent are retried only while enabled. */ }
      finally {
        current.pending = undefined;
        current.next = this.now() + delay;
      }
    })();
    return current.pending;
  }
}
