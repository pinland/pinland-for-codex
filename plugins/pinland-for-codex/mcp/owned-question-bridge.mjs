import { randomUUID } from "node:crypto";
import { codexQuestionAnswer, normalizeCodexQuestion } from "./codex-user-input.mjs";
import { fallbackServerRequestReply } from "./outbound-instructions.mjs";

const QUESTION_WAIT_MS = 590_000;
const QUESTION_LEASE_MS = 5_000;
const RECEIPT_WAIT_MS = 15_000;

function connectorApproval(question) {
  // Older connector approvals share the input method and use these fixed
  // native choices. They must stay on the approval path.
  return !question.isOther && question.options.length === 3
    && ["Accept", "Decline", "Cancel"].every(
      label => question.options.some(option => option.label === label)
    );
}

/** Relays a blocking question only on the connection that owns its turn. */
export class OwnedQuestionBridge {
  constructor(sessionID, request) {
    this.sessionID = sessionID;
    this.request = request;
  }

  receiveRequest(message, reply) {
    const question = normalizeCodexQuestion(message, this.sessionID);
    // This owner closes at turn completion. Non-blocking questions and
    // native timeout decisions can outlive the receipt we can verify here.
    if (!question || message.params.isBlocking === false || message.params.autoResolutionMs != null
        || message.params._meta?.codex_approval_kind
        || question.input.questions.some(connectorApproval)) return false;
    if (this.pending) {
      return this.pending.question.requestID === question.requestID
        && this.pending.question.turnID === question.turnID;
    }
    const pending = { id: randomUUID(), question, abort: new AbortController() };
    this.pending = pending;
    pending.lease = setInterval(() => void this.status(pending, "lease"), QUESTION_LEASE_MS);
    pending.lease.unref?.();
    this.collectAnswer(pending, message, reply).catch(() => {
      if (this.pending === pending) this.finish("failed");
    });
    return true;
  }

  async collectAnswer(pending, message, reply) {
    let result;
    try {
      result = await this.request("/v1/questions", {
        id: pending.id, sessionID: this.sessionID,
        turnID: pending.question.turnID, input: pending.question.input
      }, QUESTION_WAIT_MS, pending.abort.signal);
    } catch {
      // A lost Pinland connection leaves the owner with the native fallback.
    }
    if (this.pending !== pending) return;

    const answer = result?.status === 200
      ? codexQuestionAnswer(pending.question, result.json?.answers) : null;
    if (!answer) {
      this.finish("expired");
      reply(fallbackServerRequestReply(message));
      return;
    }
    pending.submitted = true;
    pending.receipt = setTimeout(() => this.finish("failed"), RECEIPT_WAIT_MS);
    pending.receipt.unref?.();
    reply({ id: pending.question.requestID, result: answer });
  }

  receiveNotification({ method, params }) {
    const pending = this.pending;
    if (!pending || params?.threadId !== this.sessionID) return;
    if (method === "serverRequest/resolved" && params.requestId === pending.question.requestID) {
      this.finish(pending.submitted ? "confirmed" : "expired");
    } else if ((method === "turn/completed" || method === "turn/failed")
        && (params.turn?.id ?? params.turnId) === pending.question.turnID) {
      this.finish(pending.submitted ? "failed" : "expired");
    }
  }

  finish(outcome) {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearInterval(pending.lease);
    clearTimeout(pending.receipt);
    pending.abort.abort();
    void this.status(pending, outcome);
  }

  async status(pending, outcome) {
    try { await this.request("/v1/questions/status", { id: pending.id, outcome }, 1_500); }
    catch { /* Pinland will expire a form whose owner stopped renewing its lease. */ }
  }

  close() {
    this.finish(this.pending?.submitted ? "failed" : "expired");
  }
}
