import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_CONTEXT_BYTES = 4 * 1_024 * 1_024;
const MAX_LINE_BYTES = 256 * 1_024;

/** Read the effective reviewer for this turn, never a global config default.
 * Older Codex contexts omitted the reviewer when it was the default user. */
export function approvalReviewerForTurnContext(context, turnID) {
  if (!turnID || context?.turn_id !== turnID || context.approval_policy === "never") return undefined;
  if (context.approvals_reviewer === "user") return "user";
  if (["guardian_subagent", "auto_review"].includes(context.approvals_reviewer)) return "auto";
  if (context.approvals_reviewer !== undefined) return undefined;
  const policy = context.approval_policy;
  if (["on-request", "on-failure", "untrusted"].includes(policy)
      || (policy && typeof policy === "object" && !Array.isArray(policy))) return "user";
  return undefined;
}

export function extractApprovalReviewer(text, turnID, { startedMidLine = false } = {}) {
  const lines = text.split("\n");
  if (startedMidLine) lines.shift();
  let reviewer;
  for (const line of lines) {
    if (!line || Buffer.byteLength(line) > MAX_LINE_BYTES) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === "turn_context" && entry.payload?.turn_id === turnID) {
        reviewer = approvalReviewerForTurnContext(entry.payload, turnID);
      }
    } catch { /* A writer may still be appending the last JSONL record. */ }
  }
  return reviewer;
}

/** PermissionRequest hooks can precede automatic review. An unknown reviewer
 * leaves the decision with Codex; native pending requests still surface later. */
export async function hookApprovalReviewer(payload, { fileSystem = fs.promises } = {}) {
  // MCP apps can override the turn's reviewer. Let Codex route those requests
  // first; the native observer surfaces any actual human prompt afterwards.
  if (!["Bash", "apply_patch"].includes(payload?.tool_name)) return undefined;
  if (typeof payload?.turn_id !== "string" || !payload.turn_id.trim()) return undefined;
  if (payload.approvals_reviewer !== undefined) {
    return approvalReviewerForTurnContext(payload, payload.turn_id);
  }
  if (typeof payload.transcript_path !== "string" || !path.isAbsolute(payload.transcript_path)) return undefined;
  let handle;
  try {
    handle = await fileSystem.open(payload.transcript_path, "r");
    const { size } = await handle.stat();
    const start = Math.max(0, size - MAX_CONTEXT_BYTES);
    const buffer = Buffer.alloc(Math.min(size, MAX_CONTEXT_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return extractApprovalReviewer(buffer.subarray(0, bytesRead).toString("utf8"), payload.turn_id,
      { startedMidLine: start > 0 });
  } catch { return undefined; }
  finally { await handle?.close(); }
}

let isMain = false;
try { isMain = fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch {}
if (isMain) {
  try {
    const input = fs.readFileSync(0, "utf8");
    if (Buffer.byteLength(input) <= MAX_LINE_BYTES
        && await hookApprovalReviewer(JSON.parse(input)) === "user") process.stdout.write("user");
  } catch { /* Never supply an approval decision when evidence is unavailable. */ }
}
