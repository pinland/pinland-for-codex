import fs from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

const DEFAULT_MAX_DIRECTORIES = 4_096;
const DEFAULT_MAX_DIRECTORY_ENTRIES = 100_000;
const MAX_IDENTIFIER_LENGTH = 128;

function cleanIdentifier(value) {
  if (typeof value !== "string") return undefined;
  const identifier = value.trim();
  return identifier && identifier.length <= MAX_IDENTIFIER_LENGTH
    ? identifier
    : undefined;
}

function cleanText(value, maximumLength) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text.slice(0, maximumLength) : undefined;
}

/**
 * The detector intentionally emits only generic metadata. In particular it
 * never forwards commands, paths, justifications or tool inputs. Those details
 * remain available in Codex's native approval UI.
 */
export function boundExternalApproval(value) {
  if (!value || typeof value !== "object") return undefined;
  const turnID = cleanIdentifier(value.turn_id);
  const kind = cleanText(value.kind, 64);
  const toolName = cleanText(value.tool_name, 128);
  const summary = cleanText(value.summary, 256);
  const requestID = cleanIdentifier(value.request_id);
  if (!kind || !summary) return undefined;
  if (value.request_id != null && !requestID) return undefined;
  return {
    ...(turnID ? { turn_id: turnID } : {}),
    ...(requestID ? { request_id: requestID } : {}),
    kind,
    ...(toolName ? { tool_name: toolName } : {}),
    summary
  };
}

const NATIVE_APPROVAL_KINDS = new Map([
  ["item/commandExecution/requestApproval", "command"],
  ["item/fileChange/requestApproval", "file_change"],
  ["item/permissions/requestApproval", "permissions"],
  ["mcpServer/elicitation/request", "permissions"]
]);

/** Retain only routing identity, never command arguments or approval reasons. */
export function projectDesktopApprovalRequest(request) {
  const projected = { id: request?.id, method: request?.method };
  const validRequestID = cleanIdentifier(request?.id) || Number.isSafeInteger(request?.id);
  if (validRequestID && NATIVE_APPROVAL_KINDS.has(request?.method)) {
    projected.params = {
      threadId: request.params?.threadId,
      turnId: request.params?.turnId,
      ...(request.method === "mcpServer/elicitation/request"
        && (request.params?.computerUse === true || request.params?._meta?.connector_id === "computer-use")
        ? { computerUse: true } : {})
    };
  }
  return projected;
}

/** Native requests are emitted for human decisions. Automatic reviews are
 * notification items and must never be inferred from an unfinished tool. */
export function externalApprovalFromDesktopRequests(requests, sessionID, liveTurnID) {
  if (!cleanIdentifier(sessionID) || !cleanIdentifier(liveTurnID)) return null;
  const pending = requests.find(request => NATIVE_APPROVAL_KINDS.has(request?.method)
    && (cleanIdentifier(request.id) || Number.isSafeInteger(request.id))
    && request.params?.threadId === sessionID
    && (request.params.turnId === liveTurnID
      || (request.method === "mcpServer/elicitation/request" && request.params.turnId == null)));
  if (!pending) return null;
  return {
    turn_id: liveTurnID,
    request_id: createHash("sha256").update(JSON.stringify([typeof pending.id, pending.id])).digest("hex"),
    kind: pending.params.computerUse ? "computer_use" : NATIVE_APPROVAL_KINDS.get(pending.method),
    tool_name: "Codex",
    summary: "Approval required in Codex"
  };
}

export function defaultCodexSessionsRoot(environment = process.env) {
  const codexHome = typeof environment.CODEX_HOME === "string"
    ? environment.CODEX_HOME.trim()
    : "";
  return path.join(codexHome || path.join(homedir(), ".codex"), "sessions");
}

/**
 * Searches filenames only and stops at explicit traversal ceilings. The exact
 * task id suffix avoids opening unrelated rollouts during discovery.
 */
export async function discoverRolloutPath(
  sessionsRoot,
  sessionID,
  {
    maximumDirectories = DEFAULT_MAX_DIRECTORIES,
    maximumEntries = DEFAULT_MAX_DIRECTORY_ENTRIES,
    fileSystem = fs.promises
  } = {}
) {
  const normalizedSessionID = cleanIdentifier(sessionID);
  if (!normalizedSessionID || !sessionsRoot) return undefined;
  const suffix = `-${normalizedSessionID}.jsonl`;
  const pending = [path.resolve(sessionsRoot)];
  let visitedDirectories = 0;
  let visitedEntries = 0;
  let newest;

  while (pending.length > 0
      && visitedDirectories < maximumDirectories
      && visitedEntries < maximumEntries) {
    const directory = pending.pop();
    let entries;
    try {
      entries = await fileSystem.readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    visitedDirectories += 1;
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > maximumEntries) break;
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (pending.length + visitedDirectories < maximumDirectories) {
          pending.push(candidate);
        }
        continue;
      }
      if (!entry.isFile()
          || !entry.name.startsWith("rollout-")
          || !entry.name.endsWith(suffix)) {
        continue;
      }
      try {
        const stats = await fileSystem.stat(candidate);
        if (!newest || stats.mtimeMs > newest.modifiedAt) {
          newest = { path: candidate, modifiedAt: stats.mtimeMs };
        }
      } catch {
        // The writer may rotate a rollout while discovery is in progress.
      }
    }
  }
  return newest?.path;
}

/** Unknown or unavailable native state is quiet. An unmatched escalated
 * tool can be under automatic review, already approved, or still executing;
 * none of those states proves that a person needs to act. */
export class ExternalApprovalSnapshotTracker {
  constructor({ nativeApproval = () => undefined, desktopAttention = () => undefined } = {}) {
    this.nativeApproval = nativeApproval;
    this.desktopAttention = desktopAttention;
  }

  async attach(sessions) {
    return sessions.map(session => {
      const sessionID = cleanIdentifier(session?.session_id);
      const turnID = session?.live_turn?.is_active === true
        ? cleanIdentifier(session.live_turn.turn_id) : undefined;
      const marker = sessionID && turnID
        ? boundExternalApproval(this.nativeApproval(sessionID, turnID)) : undefined;
      const fallback = sessionID ? boundExternalApproval(this.desktopAttention(sessionID)) : undefined;
      if (fallback?.turn_id && !marker
          && (!turnID || turnID === fallback.turn_id)) {
        // A separate read-only app-server can report interrupted while the
        // Desktop owner is still waiting. Publish the owner's wait without
        // synthesizing a live turn or a terminal transition.
        return { ...session,
          ...(session.live_turn?.is_active === false ? { live_turn: null } : {}),
          external_approval: fallback };
      }
      return { ...session, external_approval: marker?.turn_id === turnID ? marker || null : null };
    });
  }
}
