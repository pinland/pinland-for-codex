import assert from "node:assert/strict";
import test from "node:test";
import {
  boundExternalApproval,
  discoverRolloutPath,
  ExternalApprovalSnapshotTracker,
  externalApprovalFromDesktopRequests,
  projectDesktopApprovalRequest
} from "./external-approval.mjs";

const active = [{ session_id: "task", live_turn: { turn_id: "turn", is_active: true } }];
const request = (method = "item/commandExecution/requestApproval", extra = {}) => ({
  id: "native-request", method, params: { threadId: "task", turnId: "turn", ...extra }
});
const marker = {
  turn_id: "turn", kind: "command", tool_name: "Codex", summary: "Approval required in Codex"
};

test("a native human approval yields generic metadata without tool inputs or decision controls", () => {
  const projected = projectDesktopApprovalRequest(request(undefined, {
    command: "touch /private/sensitive-name", reason: "private reason",
    permissions: { fileSystem: { write: ["/private/sensitive-name"] } }
  }));
  assert.deepEqual(projected, {
    id: "native-request", method: "item/commandExecution/requestApproval",
    params: { threadId: "task", turnId: "turn" }
  });
  const { request_id, ...metadata } = externalApprovalFromDesktopRequests([projected], "task", "turn");
  assert.deepEqual(metadata, marker);
  assert.match(request_id, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(projected), /sensitive-name|private reason/);
  assert.equal(Object.hasOwn(marker, "request_id"), false);
});

test("only current native human request types create approval markers", () => {
  for (const [method, kind] of [["item/commandExecution/requestApproval", "command"],
    ["item/fileChange/requestApproval", "file_change"], ["item/permissions/requestApproval", "permissions"],
    ["mcpServer/elicitation/request", "permissions"]]) {
    const requests = [projectDesktopApprovalRequest(request(method))];
    assert.equal(externalApprovalFromDesktopRequests(requests, "task", "turn")?.kind, kind);
    assert.equal(externalApprovalFromDesktopRequests(requests, "other-task", "turn"), null);
    assert.equal(externalApprovalFromDesktopRequests(requests, "task", "old-turn"), null);
  }
  for (const method of ["item/autoApprovalReview/started", "item/autoApprovalReview/completed",
    "item/tool/requestUserInput", "item/tool/call", "unknown"]) {
    assert.equal(externalApprovalFromDesktopRequests([projectDesktopApprovalRequest(request(method))], "task", "turn"), null);
  }
  assert.equal(externalApprovalFromDesktopRequests([{ ...request(), id: null }], "task", "turn"), null);
});

test("Computer Use human approval remains visible and private under automatic review", () => {
  const raw = request("mcpServer/elicitation/request", {
    _meta: { connector_id: "computer-use", private: "private metadata" }, message: "private reason"
  });
  const projected = projectDesktopApprovalRequest(raw);
  assert.equal(externalApprovalFromDesktopRequests([projected], "task", "turn")?.kind, "computer_use");
  assert.deepEqual(projectDesktopApprovalRequest(projected), projected);
  assert.doesNotMatch(JSON.stringify(projected), /private metadata|private reason/);
  for (const turnId of [undefined, null]) {
    const threadScoped = projectDesktopApprovalRequest({ ...raw, params: { ...raw.params, turnId } });
    assert.equal(externalApprovalFromDesktopRequests([threadScoped], "task", "turn")?.kind, "computer_use");
    assert.equal(externalApprovalFromDesktopRequests([projectDesktopApprovalRequest(request(undefined, { turnId }))],
      "task", "turn"), null, "Command approval must still have a matching turn");
  }
});

test("unknown native state and unfinished escalated tools never produce a speculative alert", async () => {
  let reads = 0;
  const tracker = new ExternalApprovalSnapshotTracker({ discover: () => { reads++; throw Error("must not scan rollouts"); } });
  for (const approvalsReviewer of ["user", "guardian_subagent", "auto_review", "future-reviewer"]) {
    const result = await tracker.attach([{ ...active[0], approvalsReviewer,
      external_approval: marker, pending_tool: { sandbox_permissions: "require_escalated", has_output: false } }]);
    assert.equal(result[0].external_approval, null);
  }
  assert.equal(reads, 0);
});

test("native resolution clears an approval even while its escalated command is still running", async () => {
  let requests = [projectDesktopApprovalRequest(request())];
  const expected = externalApprovalFromDesktopRequests(requests, "task", "turn");
  const tracker = new ExternalApprovalSnapshotTracker({
    nativeApproval: (sessionID, turnID) => externalApprovalFromDesktopRequests(requests, sessionID, turnID)
  });
  assert.deepEqual((await tracker.attach(active))[0].external_approval, expected);
  requests = [];
  assert.equal((await tracker.attach(active))[0].external_approval, null);
  requests = [projectDesktopApprovalRequest(request())];
  assert.equal((await tracker.attach([{ ...active[0], live_turn: { turn_id: "next-turn", is_active: true } }]))[0].external_approval, null);
});

test("sequential same-kind approvals carry distinct opaque identities and repeated snapshots keep theirs", () => {
  const first = projectDesktopApprovalRequest({ ...request(), id: 8 });
  const second = projectDesktopApprovalRequest({ ...request(), id: "8" });
  const a = externalApprovalFromDesktopRequests([first], "task", "turn");
  assert.deepEqual(externalApprovalFromDesktopRequests([first], "task", "turn"), a);
  assert.notEqual(externalApprovalFromDesktopRequests([second], "task", "turn").request_id, a.request_id);
  assert.equal(boundExternalApproval({ ...marker, request_id: "x".repeat(129) }), undefined);
});

test("tracker does not surface native approvals for inactive turns or accept a mismatched marker", async () => {
  let calls = 0;
  const tracker = new ExternalApprovalSnapshotTracker({ nativeApproval: () => { calls++; return marker; } });
  const result = await tracker.attach([
    ...active,
    { session_id: "done", live_turn: { turn_id: "turn", is_active: false } },
    { session_id: "idle", live_turn: null },
    { session_id: "", live_turn: active[0].live_turn }
  ]);
  assert.deepEqual(result.map(s => s.external_approval), [marker, null, null, null]);
  assert.equal(calls, 1);
  assert.equal((await tracker.attach([{ ...active[0], live_turn: { turn_id: "new-turn", is_active: true } }]))[0].external_approval, null);
});

test("bounds external approval metadata", () => {
  assert.deepEqual(boundExternalApproval({
    turn_id: " turn ",
    kind: "command",
    tool_name: "Codex",
    summary: "Approval required in Codex"
  }), {
    turn_id: "turn",
    kind: "command",
    tool_name: "Codex",
    summary: "Approval required in Codex"
  });
  assert.equal(boundExternalApproval({
    kind: "command",
    summary: ""
  }), undefined);
});

test("rollout discovery reads filenames only, matches the exact task suffix, and picks newest", async () => {
  const directory = (name) => ({
    name,
    isDirectory: () => true,
    isFile: () => false
  });
  const file = (name) => ({
    name,
    isDirectory: () => false,
    isFile: () => true
  });
  const tree = new Map([
    ["/sessions", [directory("old"), directory("new")]],
    ["/sessions/old", [file("rollout-old-task-1.jsonl")]],
    ["/sessions/new", [
      file("unrelated-task-1.jsonl"),
      file("rollout-lookalike-task-10.jsonl"),
      file("rollout-new-task-1.jsonl")
    ]]
  ]);
  const stats = new Map([
    ["/sessions/old/rollout-old-task-1.jsonl", { mtimeMs: 100 }],
    ["/sessions/new/rollout-new-task-1.jsonl", { mtimeMs: 200 }]
  ]);
  const touched = [];
  const result = await discoverRolloutPath("/sessions", "task-1", {
    fileSystem: {
      readdir: async (candidate) => tree.get(candidate) || [],
      stat: async (candidate) => {
        touched.push(candidate);
        return stats.get(candidate);
      }
    }
  });

  assert.equal(result, "/sessions/new/rollout-new-task-1.jsonl");
  assert.deepEqual(touched.sort(), [...stats.keys()].sort());
});
