import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { approvalReviewerForTurnContext, extractApprovalReviewer, hookApprovalReviewer } from "./approval-reviewer.mjs";

const context = (reviewer = "user", turnID = "turn", policy = "on-request") => ({
  turn_id: turnID, approval_policy: policy, approvals_reviewer: reviewer
});
const line = value => JSON.stringify({ type: "turn_context", payload: value });

test("effective turn context distinguishes manual, automatic, legacy and unknown reviewers", () => {
  assert.equal(approvalReviewerForTurnContext(context(), "turn"), "user");
  for (const reviewer of ["auto_review", "guardian_subagent"]) {
    assert.equal(approvalReviewerForTurnContext(context(reviewer), "turn"), "auto");
  }
  for (const value of [context("future-reviewer"), context(null), context("user", "old"),
    context("user", "turn", "never"), { turn_id: "turn" }]) {
    assert.equal(approvalReviewerForTurnContext(value, "turn"), undefined);
  }
  const legacy = context(); delete legacy.approvals_reviewer;
  assert.equal(approvalReviewerForTurnContext(legacy, "turn"), "user");
});

test("reviewer follows the latest matching context and never a previous turn or lookalike message", () => {
  assert.equal(extractApprovalReviewer([
    line(context()), "partial record", line(context("guardian_subagent")),
    line(context("user", "other")), JSON.stringify({ type: "response_item", payload: context() })
  ].join("\n"), "turn"), "auto");
  assert.equal(extractApprovalReviewer(line(context()), "turn", { startedMidLine: true }), undefined);
});

test("hook reads bounded current-turn metadata and leaves unreadable or absent evidence to Codex", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pinland-reviewer-"));
  try {
    const transcript = path.join(root, "rollout.jsonl");
    fs.writeFileSync(transcript, `${line(context("guardian_subagent"))}\n`);
    const payload = { turn_id: "turn", tool_name: "Bash", transcript_path: transcript };
    assert.equal(await hookApprovalReviewer(payload), "auto");
    assert.equal(await hookApprovalReviewer({ ...payload, turn_id: "other" }), undefined);
    assert.equal(await hookApprovalReviewer({ turn_id: "turn", transcript_path: root }), undefined);
    assert.equal(await hookApprovalReviewer({ turn_id: "turn" }), undefined);
    assert.equal(await hookApprovalReviewer({ ...payload, approvals_reviewer: "user" }), "user");
    assert.equal(await hookApprovalReviewer({ ...payload, approvals_reviewer: "user", tool_name: "mcp__app__action" }), undefined);
    assert.equal(await hookApprovalReviewer({ ...payload, approvals_reviewer: "user", tool_name: "request_permissions" }), undefined);
    fs.appendFileSync(transcript, `\n${"x".repeat(4 * 1024 * 1024)}\n`);
    assert.equal(await hookApprovalReviewer(payload), undefined, "Do not scan unbounded old history");
    fs.appendFileSync(transcript, `${line(context())}\n`);
    assert.equal(await hookApprovalReviewer(payload), "user");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Execute the actual shell hook and helper with an isolated token, a fake
// transport and a fake wake command. No user's bridge, app or config is used.
function runHook(reviewer, { event = "PermissionRequest", transcript = true, tool = "Bash" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pinland-reviewer-hook-"));
  try {
    const scripts = path.join(root, "scripts"), modules = path.join(root, "mcp"), data = path.join(root, "data");
    for (const dir of [scripts, modules, data]) fs.mkdirSync(dir);
    const trace = path.join(root, "trace"), transport = path.join(root, "transport"), wake = path.join(root, "wake");
    fs.writeFileSync(transport, `#!/bin/zsh
      output=""; route="";
      while (( $# )); do
        if [[ "$1" == "--output" ]]; then output="$2"; shift 2;
        else route="$1"; shift; fi
      done
      print -r -- "$route" >> "$QA_TRACE"
      print -rn -- '{"from":"human-approval-bridge"}' > "$output"
      case "$route" in */v1/health) print -rn -- 204 ;; *) print -rn -- 200 ;; esac
    `, { mode: 0o700 });
    fs.writeFileSync(wake, '#!/bin/zsh\nprint -r -- wake >> "$QA_TRACE"\n', { mode: 0o700 });
    fs.copyFileSync(fileURLToPath(new URL("./approval-reviewer.mjs", import.meta.url)), path.join(modules, "approval-reviewer.mjs"));
    fs.copyFileSync(fileURLToPath(new URL("../scripts/launch-pinland-mcp", import.meta.url)), path.join(scripts, "launch-pinland-mcp"));
    fs.chmodSync(path.join(scripts, "launch-pinland-mcp"), 0o700);
    const script = path.join(scripts, "pinland-hook.zsh");
    fs.writeFileSync(script, fs.readFileSync(fileURLToPath(new URL("../scripts/pinland-hook.zsh", import.meta.url)), "utf8")
      .replaceAll("/usr/bin/curl", JSON.stringify(transport)).replaceAll("/usr/bin/open", JSON.stringify(wake)));
    fs.writeFileSync(path.join(data, "bridge-token"), "a".repeat(64));
    fs.writeFileSync(path.join(data, "paired"), "");
    const rollout = path.join(root, "rollout.jsonl");
    if (transcript) fs.writeFileSync(rollout, `${line(context(reviewer))}\n`);
    const result = spawnSync("/bin/zsh", [script, "lifecycle"], {
      encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ hook_event_name: event, session_id: "task", turn_id: "turn", tool_name: tool, transcript_path: rollout }),
      env: { ...process.env, PLUGIN_ROOT: root, PLUGIN_DATA: data, CODEX_MCP_NODE_PATH: process.execPath, QA_TRACE: trace }
    });
    assert.equal(result.status, 0, result.stderr);
    return { output: result.stdout, trace: fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "" };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test("automatic or unknown PermissionRequest hooks neither wake Pinland nor block automatic review", () => {
  for (const reviewer of ["guardian_subagent", "auto_review", "future-reviewer", null]) {
    assert.deepEqual(runHook(reviewer), { output: "", trace: "" });
  }
  assert.deepEqual(runHook("user", { transcript: false }), { output: "", trace: "" });
  assert.deepEqual(runHook("user", { tool: "mcp__app__action" }), { output: "", trace: "" });
});

test("human PermissionRequest still relays one decision and ordinary lifecycle events are unaffected", () => {
  const human = runHook("user");
  assert.deepEqual(JSON.parse(human.output), { from: "human-approval-bridge" });
  assert.equal(human.trace.match(/\/v1\/hooks/g)?.length, 1);
  assert.equal(human.trace.match(/wake/g)?.length, 1);
  assert.match(runHook("user", { tool: "apply_patch" }).trace, /\/v1\/hooks/);
  const lifecycle = runHook("guardian_subagent", { event: "PreToolUse" });
  assert.match(lifecycle.trace, /\/v1\/hooks/);
});
