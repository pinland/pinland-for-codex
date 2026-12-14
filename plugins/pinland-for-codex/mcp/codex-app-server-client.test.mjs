import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

import { CodexAppServerClient } from "./codex-app-server-client.mjs";
import { OwnedQuestionBridge } from "./owned-question-bridge.mjs";

class FakeChild extends EventEmitter {
  constructor({ exitOnStdinEnd = true, exitOnSignal } = {}) {
    super();
    this.stdout = new PassThrough();
    this.replies = [];
    this.signals = [];
    this.exitOnSignal = exitOnSignal;
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        for (const line of chunk.toString("utf8").trim().split("\n")) {
          if (!line) continue;
          const message = JSON.parse(line);
          if (message.method === "initialize" && message.id !== undefined) {
            setImmediate(() => this.send({ id: message.id, result: {} }));
          }
          if (message.result) this.replies.push(message);
        }
        callback();
      },
      final: (callback) => {
        if (exitOnStdinEnd) setImmediate(() => this.emit("exit", 0, null));
        callback();
      }
    });
  }

  send(message) {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  kill(signal = "SIGTERM") {
    this.signals.push(signal);
    if (this.exitOnSignal === signal) {
      setImmediate(() => this.emit("exit", null, signal));
    }
    return true;
  }
}

const ownedQuestion = (id = 19) => ({ id, method: "item/tool/requestUserInput", params: {
  threadId: "thread-1", turnId: "turn-1", isBlocking: true,
  questions: [{ id: "color", header: "Color", question: "Choose a color", options: [
    { label: "Blue", description: "First choice" }, { label: "Green", description: "Second choice" }
  ] }]
} });
const flush = () => new Promise(resolve => setImmediate(resolve));

async function questionClient() {
  const child = new FakeChild();
  const questions = [];
  const statuses = [];
  const bridge = new OwnedQuestionBridge("thread-1", (route, body, _timeout, signal) => {
    if (route === "/v1/questions") {
      return new Promise(resolve => questions.push({ body, signal, resolve }));
    }
    statuses.push(body);
    return Promise.resolve({ status: 204 });
  });
  const client = new CodexAppServerClient("/fake/codex", undefined, {
    spawnProcess: () => child, questionBridge: bridge
  });
  await client.start();
  return { child, client, questions, statuses };
}

test("an owned question waits for the user and the exact native request receipt", async () => {
  const { child, client, questions, statuses } = await questionClient();
  try {
    child.send(ownedQuestion());
    child.send(ownedQuestion());
    await flush();
    assert.equal(questions.length, 1);
    assert.equal(questions[0].body.sessionID, "thread-1");
    assert.equal(questions[0].body.turnID, "turn-1");
    assert.deepEqual(child.replies, []);
    questions[0].resolve({ status: 200, json: { answers: { color: "Green" } } });
    await flush();
    assert.deepEqual(child.replies, [{ id: 19, result: { answers: { color: { answers: ["Green"] } } } }]);
    child.send({ method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: "19" } });
    child.send({ method: "serverRequest/resolved", params: { threadId: "other", requestId: 19 } });
    await flush();
    assert.deepEqual(statuses, []);
    child.send({ method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: 19 } });
    await flush();
    assert.deepEqual(statuses, [{ id: questions[0].body.id, outcome: "confirmed" }]);
  } finally { await client.close(); }
});

test("a resolved or closed native question drops late answers", async () => {
  const { child, client, questions, statuses } = await questionClient();
  try {
    child.send(ownedQuestion());
    await flush();
    child.send({ method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: 19 } });
    await flush();
    assert.equal(questions[0].signal.aborted, true);
    assert.deepEqual(statuses, [{ id: questions[0].body.id, outcome: "expired" }]);
    questions[0].resolve({ status: 200, json: { answers: { color: "Green" } } });
    child.send(ownedQuestion(20));
    await flush();
    assert.equal(questions.length, 2);
    await client.close();
    assert.equal(questions[1].signal.aborted, true);
    questions[1].resolve({ status: 200, json: { answers: { color: "Blue" } } });
    await flush();
    assert.deepEqual(child.replies, []);
    assert.equal(statuses[1].outcome, "expired");
  } finally { await client.close(); }
});

test("foreign, sensitive and non-blocking requests stay out of the owned question form", async () => {
  const { child, client, questions } = await questionClient();
  const foreign = ownedQuestion(21);
  foreign.params.threadId = "foreign";
  const secret = ownedQuestion(22);
  secret.params.questions[0].isSecret = true;
  const asynchronous = ownedQuestion(23);
  asynchronous.params.isBlocking = false;
  const approval = ownedQuestion(24);
  approval.params.questions[0].options = ["Accept", "Decline", "Cancel"].map(label => ({ label, description: "" }));
  try {
    for (const request of [foreign, secret, asynchronous, approval]) child.send(request);
    await flush();
    assert.deepEqual(questions, []);
    assert.deepEqual(child.replies, [21, 22, 23, 24].map(id => ({ id, result: { answers: {} } })));
  } finally { await client.close(); }
});

test("turn lifecycle notifications are buffered and matched to the owned turn", async () => {
  const child = new FakeChild();
  const client = new CodexAppServerClient("/fake/codex", async () => ({}), {
    spawnProcess: () => child,
    closeGraceMilliseconds: 10,
    forceKillGraceMilliseconds: 10
  });
  await client.start();

  child.send({
    method: "turn/started",
    params: { threadId: "thread-1", turn: { id: "turn-1" } }
  });
  assert.deepEqual(await client.waitForTurnStarted("thread-1", 10), {
    threadID: "thread-1",
    turnID: "turn-1"
  });

  child.send({
    method: "turn/completed",
    params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } }
  });
  const terminal = await client.waitForTurnTerminal("thread-1", "turn-1", 10);
  assert.equal(terminal.threadID, "thread-1");
  assert.equal(terminal.turnID, "turn-1");
  assert.equal(terminal.message.method, "turn/completed");

  await client.close();
  assert.equal(client.exited, true);
  assert.deepEqual(child.signals, []);
});

test("close waits for exit and escalates a stuck app-server through SIGKILL", async () => {
  const child = new FakeChild({
    exitOnStdinEnd: false,
    exitOnSignal: "SIGKILL"
  });
  const client = new CodexAppServerClient("/fake/codex", async () => ({}), {
    spawnProcess: () => child,
    closeGraceMilliseconds: 2,
    forceKillGraceMilliseconds: 10
  });
  await client.start();
  await client.close();

  assert.equal(client.exited, true);
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});
