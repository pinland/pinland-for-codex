import assert from "node:assert/strict";
import test from "node:test";
import { DesktopAttention, readDesktopAttention } from "./desktop-thread-attention.mjs";
import { ExternalApprovalSnapshotTracker } from "./external-approval.mjs";

const inputs = ["question", "approval", "automatic", "idle", "remote", "cleared"];
const marker = { session_id: "question", turn_id: "turn-question", kind: "user_input" };
const reply = sessions => ({ status: 200, json: { schema_version: 1, sessions } });

test("Desktop waits are read only for local active pins, reconfirmed, and projected without content", async () => {
  const pin = id => ({ id, kind: "codex", hostId: id === "remote" ? "elsewhere" : "local",
    status: id === "idle" ? "idle" : "active" });
  const calls = [];
  const channel = { async verifiedClient() {
    return { async request(method, input) {
      assert.equal(method, "tools/call");
      assert.equal(input.callerSource, "codex");
      calls.push(input);
      const id = input.threadId;
      const data = input.tool === "list_threads"
        ? { pinnedThreads: [...inputs, "unrequested"].map(pin) }
        : {
            thread: { ...pin(id), status: { type: "active", activeFlags:
              id === "automatic" || (id === "cleared" && input.arguments.turnLimit) ? []
                : id === "approval" ? ["waitingOnApproval"] : ["waitingOnUserInput"] } },
            turns: [{ id: `turn-${id}`, status: "inProgress", items: [{ text: "private test detail" }] }]
          };
      return { contentItems: [{ type: "inputText", text: JSON.stringify(data) }] };
    } };
  } };
  assert.deepEqual(await readDesktopAttention(channel, inputs), [
    marker, { session_id: "approval", turn_id: "turn-approval", kind: "approval" }
  ]);
  assert.deepEqual([...new Set(calls.slice(1).map(value => value.threadId))],
    ["question", "approval", "automatic", "cleared"]);
});

test("a cached Desktop wait expires on disconnect, unpin or replacement by a newer turn", async () => {
  let now = 0;
  const latest = new DesktopAttention(async () => reply([marker]), () => now);
  await latest.update(["question"], "token", "epoch");
  const tracker = new ExternalApprovalSnapshotTracker({ desktopAttention: id => latest.marker(id) });
  const old = { session_id: "question", live_turn: { turn_id: "turn-question", is_active: false } };
  const [pending] = await tracker.attach([old]);
  assert.equal(pending.live_turn, null);
  assert.equal(pending.external_approval.kind, "user_input");
  const [newer] = await tracker.attach([{ ...old, live_turn: { turn_id: "turn-next", is_active: true } }]);
  assert.equal(newer.external_approval, null);
  now = 13_000;
  assert.equal(latest.marker("question"), undefined);
  await latest.update(["question"], "token", "epoch");
  await latest.update(["other"], "token", "epoch");
  assert.equal(latest.marker("question"), undefined);

  let resolve;
  const delayed = new DesktopAttention(() => new Promise(callback => { resolve = callback; }));
  const waiting = delayed.update(["question"], "token", "epoch");
  delayed.reset();
  resolve(reply([marker]));
  await waiting;
  assert.equal(delayed.marker("question"), undefined);
});
