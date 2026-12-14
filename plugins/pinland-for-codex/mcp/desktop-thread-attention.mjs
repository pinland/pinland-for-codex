import { randomUUID } from "node:crypto";

export const DESKTOP_ATTENTION_PATH = "/v1/threads/attention";
const POLL_INTERVAL_MS = 5_000;
const STATUS_MAX_AGE_MS = 12_000;
const identifier = value => typeof value === "string" && value.length > 0
  && value.length <= 128 && value === value.trim();

export function attentionSessionIDs(body) {
  const ids = body?.session_ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 256
      || !ids.every(identifier) || new Set(ids).size !== ids.length) return undefined;
  return ids;
}

async function readThreadTool(client, threadID, tool, args) {
  const callId = `pinland-attention-${randomUUID()}`;
  const result = await client.request("tools/call", {
    namespace: "codex_app", callerSource: "codex",
    callId, turnId: callId, threadId: threadID,
    tool, arguments: args
  }, 2_000);
  for (const item of result?.contentItems ?? []) {
    if (item?.type !== "inputText") continue;
    try { return JSON.parse(item.text); } catch { /* Ignore non-JSON tool results. */ }
  }
  throw new Error("Codex did not return thread status");
}

function pendingInteraction(thread, id) {
  if (thread?.id !== id || thread.kind !== "codex" || thread.hostId !== "local"
      || thread.status?.type !== "active" || !Array.isArray(thread.status.activeFlags)) return undefined;
  const flags = thread.status.activeFlags;
  if (flags.includes("waitingOnApproval")) return "approval";
  if (flags.includes("waitingOnUserInput")) return "user_input";
  return undefined;
}

/** The Desktop owner reports only positive human-waiting flags. Transcript,
 * approval details and answer forms are excluded from this fallback. */
export async function readDesktopAttention(channel, sessionIDs, signal) {
  const client = await channel.verifiedClient();
  const pinned = await readThreadTool(client, sessionIDs[0], "list_threads", { limit: 1 });
  if (!Array.isArray(pinned?.pinnedThreads)) throw new Error("Codex did not return pinned tasks");
  const wanted = new Set(sessionIDs);
  const active = pinned.pinnedThreads.filter(thread =>
    thread?.kind === "codex" && thread.hostId === "local" && thread.status === "active" && wanted.has(thread.id));
  const markers = [];
  for (let start = 0; start < active.length && !signal?.aborted; start += 4) {
    const states = await Promise.all(active.slice(start, start + 4).map(async ({ id }) => {
      const detail = await readThreadTool(client, id, "read_thread", { threadId: id, includeTurns: false });
      if (!pendingInteraction(detail?.thread, id) || signal?.aborted) return;
      const latest = await readThreadTool(client, id, "read_thread", { threadId: id, turnLimit: 1 });
      const kind = pendingInteraction(latest?.thread, id);
      const turn = latest?.turns?.[0];
      if (kind && identifier(turn?.id) && ["inProgress", "interrupted"].includes(turn.status)) {
        return { session_id: id, turn_id: turn.id, kind };
      }
    }));
    markers.push(...states.filter(Boolean));
  }
  return markers;
}

/** A short-lived view of Desktop-owned waits while its direct router is
 * unavailable. Update off the pin sync loop so slow native reads stay isolated. */
export class DesktopAttention {
  constructor(read, now = Date.now) {
    this.read = read;
    this.now = now;
    this.reset();
  }

  reset() {
    this.observation = undefined;
    this.pending = undefined;
    this.nextRead = 0;
    this.wanted = new Set();
  }

  async update(sessionIDs, token, epoch) {
    if (epoch !== this.epoch || token !== this.token) this.reset();
    this.epoch = epoch;
    this.token = token;
    this.wanted = new Set(sessionIDs);
    if (!sessionIDs.length) {
      this.reset();
      return;
    }
    if (this.pending || this.now() < this.nextRead) return;
    const request = {};
    const requested = new Set(sessionIDs);
    this.pending = request;
    this.nextRead = this.now() + POLL_INTERVAL_MS;
    try {
      const reply = await this.read(sessionIDs, token);
      if (this.pending !== request || reply?.status !== 200 || reply.json?.schema_version !== 1
          || !Array.isArray(reply.json?.sessions) || reply.json.sessions.length > sessionIDs.length) return;
      const results = new Map();
      for (const row of reply.json.sessions) {
        if (!requested.has(row?.session_id) || !this.wanted.has(row.session_id) || !identifier(row.turn_id)
            || !["approval", "user_input"].includes(row.kind)) continue;
        results.set(row.session_id, { turn_id: row.turn_id, kind: row.kind });
      }
      this.observation = { at: this.now(), results };
    } catch {
      // A transient outage expires the last observation on its normal lease.
    } finally {
      if (this.pending === request) this.pending = undefined;
    }
  }

  get isAvailable() {
    return this.observation !== undefined && this.now() - this.observation.at <= STATUS_MAX_AGE_MS;
  }

  marker(sessionID) {
    if (!this.wanted.has(sessionID) || !this.isAvailable) return undefined;
    const marker = this.observation.results.get(sessionID);
    if (!marker) return undefined;
    return { ...marker, tool_name: "Codex",
      summary: marker.kind === "user_input" ? "Answer required in Codex" : "Approval required in Codex" };
  }
}
