/*
 * TC-014: integration tests for the copilot Socket.IO namespace (TC-004).
 * Covers auth/RBAC on connect, copilot:stream payload format, reconnection
 * replay of missed tokens, ownership, validation, shared rate limit and errors.
 */
const h = require("./harness");
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { Server } = require("socket.io");
const { io: connect } = require("socket.io-client");

const initCopilotSocket = require("../../sockets/copilotSocket");
const permissionService = require("../../services/permissionService");
const sessionStore = require("../../services/copilot/sessionStore");
const { limiters } = require("../../services/copilot/rateLimiter");

let fakeServer;
let httpServer;
let url;
const clients = [];

test.before(async () => {
    fakeServer = await h.startFakeOpenAI();
    httpServer = http.createServer();
    initCopilotSocket(new Server(httpServer));
    await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${httpServer.address().port}/copilot`;
});

test.after(() => {
    clients.forEach((c) => c.close());
    httpServer.close();
    fakeServer.close();
    // socket.io keeps the process alive otherwise
    setTimeout(() => process.exit(0), 50).unref();
});

test.beforeEach(() => {
    h.resetFake();
    permissionService.resetForTests();
    sessionStore.resetForTests();
    Object.values(limiters).forEach((l) => l.reset());
});

function client(userId) {
    const socket = connect(url, {
        auth: userId ? { token: h.tokenFor(userId) } : {},
        transports: ["websocket"],
        reconnection: false,
        forceNew: true,
    });
    clients.push(socket);
    return socket;
}

const connected = (socket) =>
    new Promise((resolve, reject) => {
        socket.once("connect", () => resolve(socket));
        socket.once("connect_error", reject);
    });

const connectError = (socket) => new Promise((resolve) => socket.once("connect_error", resolve));

/** Collects copilot:stream events until isComplete (or an error). */
function collect(socket, { until = (e) => e.isComplete } = {}) {
    const events = [];
    return new Promise((resolve) => {
        socket.on("copilot:stream", (e) => {
            events.push(e);
            if (until(e, events)) resolve(events);
        });
        socket.on("copilot:error", (e) => resolve([...events, { error: e }]));
    });
}

const ask = (socket, payload) => new Promise((resolve) => socket.emit("copilot:ask", payload, resolve));

// ---------------------------------------------------------------- connect auth
test("connect without a token is rejected with AUTH_REQUIRED", async () => {
    const err = await connectError(client(null));
    assert.equal(err.data.code, "AUTH_REQUIRED");
});

test("connect with an invalid token is rejected", async () => {
    const socket = connect(url, { auth: { token: "garbage" }, transports: ["websocket"], reconnection: false, forceNew: true });
    clients.push(socket);
    assert.equal((await connectError(socket)).data.code, "AUTH_REQUIRED");
});

test("role without copilot:access is rejected with PERMISSION_DENIED", async () => {
    const err = await connectError(client(6));
    assert.equal(err.data.code, "PERMISSION_DENIED");
});

// ---------------------------------------------------------------- streaming
test("copilot:ask streams copilot:stream {sessionId, token, isComplete} in order", async () => {
    const socket = await connected(client(2));
    const done = collect(socket);
    const ack = await ask(socket, { question: "What is a closure?", contextType: "general", sessionId: "sock-1" });
    assert.deepEqual(ack, { ok: true, sessionId: "sock-1" });

    const events = await done;
    const tokens = events.filter((e) => !e.isComplete);
    assert.deepEqual(tokens.map((e) => e.token), ["Hel", "lo", " world"]);
    assert.deepEqual(tokens.map((e) => e.seq), [1, 2, 3]);
    for (const e of tokens) {
        assert.deepEqual(Object.keys(e).sort(), ["isComplete", "seq", "sessionId", "token"]);
        assert.equal(e.sessionId, "sock-1");
        assert.equal(e.isComplete, false);
    }
    const final = events.at(-1);
    assert.equal(final.isComplete, true);
    assert.equal(final.token, "");
    assert.equal(final.seq, 4);
    assert.equal(final.tokenCount, 3);
    assert.equal(typeof final.latencyMs, "number");
});

test("a sessionId is generated when the client does not send one", async () => {
    const socket = await connected(client(2));
    const done = collect(socket);
    const ack = await ask(socket, { question: "hi", contextType: "general" });
    assert.equal(ack.ok, true);
    assert.match(ack.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal((await done).at(-1).sessionId, ack.sessionId);
});

// ---------------------------------------------------------------- reconnection replay
test("reconnection replays missed tokens, then continues live, without duplicates", async () => {
    h.fake.tokens = ["A", "B", "C", "D", "E", "F"];
    h.fake.delayMs = 60;

    const first = await connected(client(2));
    const firstEvents = collect(first, { until: (e, all) => all.length === 2 });
    await ask(first, { question: "q", contextType: "general", sessionId: "replay-1" });
    const received = await firstEvents;
    assert.deepEqual(received.map((e) => e.seq), [1, 2]);
    first.disconnect(); // connection drops mid-answer

    await h.sleep(130); // tokens keep being generated while offline

    const second = await connected(client(2));
    const rest = collect(second);
    const ack = await new Promise((r) => second.emit("copilot:resume", { sessionId: "replay-1", lastSeq: 2 }, r));
    assert.equal(ack.ok, true);
    assert.ok(ack.replayed >= 1, "some tokens were generated while disconnected");

    const after = await rest;
    const tokens = after.filter((e) => !e.isComplete);
    assert.deepEqual(tokens.map((e) => e.seq), [3, 4, 5, 6]);
    assert.equal([...received, ...tokens].map((e) => e.token).join(""), "ABCDEF");
    assert.equal(after.at(-1).isComplete, true);
});

test("resume after completion replays the remainder and the completion event", async () => {
    const socket = await connected(client(2));
    const done = collect(socket);
    await ask(socket, { question: "q", contextType: "general", sessionId: "replay-2" });
    await done;

    const other = await connected(client(2));
    const replay = collect(other);
    const ack = await new Promise((r) => other.emit("copilot:resume", { sessionId: "replay-2", lastSeq: 1 }, r));
    assert.deepEqual({ ok: ack.ok, replayed: ack.replayed, complete: ack.complete }, { ok: true, replayed: 2, complete: true });
    const events = await replay;
    assert.deepEqual(events.map((e) => e.seq), [2, 3, 4]);
    assert.equal(events.at(-1).isComplete, true);
});

test("a user cannot resume another user's session", async () => {
    const owner = await connected(client(2));
    const done = collect(owner);
    await ask(owner, { question: "q", contextType: "general", sessionId: "private-1" });
    await done;

    const intruder = await connected(client(5));
    const ack = await new Promise((r) => intruder.emit("copilot:resume", { sessionId: "private-1", lastSeq: 0 }, r));
    assert.equal(ack.ok, false);
    assert.equal(ack.code, "SESSION_NOT_FOUND");
});

// ---------------------------------------------------------------- errors / limits
test("invalid payload -> copilot:error VALIDATION_ERROR", async () => {
    const socket = await connected(client(2));
    const ack = await ask(socket, { contextType: "general" });
    assert.equal(ack.ok, false);
    assert.equal(ack.code, "VALIDATION_ERROR");
    const resumeAck = await new Promise((r) => socket.emit("copilot:resume", {}, r));
    assert.equal(resumeAck.code, "VALIDATION_ERROR");
});

test("rate limit is shared with the HTTP API -> RATE_LIMITED", async () => {
    const limit = Number(process.env.COPILOT_CHAT_LIMIT);
    for (let i = 0; i < limit; i += 1) limiters.chat.hit("user:2"); // e.g. used up over HTTP
    const socket = await connected(client(2));
    const ack = await ask(socket, { question: "q", contextType: "general" });
    assert.equal(ack.code, "RATE_LIMITED");
});

test("a second question on a session that is still streaming -> SESSION_BUSY", async () => {
    h.fake.delayMs = 40;
    const socket = await connected(client(2));
    const done = collect(socket);
    await ask(socket, { question: "q1", contextType: "general", sessionId: "busy-1" });
    const second = await ask(socket, { question: "q2", contextType: "general", sessionId: "busy-1" });
    assert.equal(second.code, "SESSION_BUSY");
    await done;
});

test("permission revoked after connecting -> PERMISSION_DENIED on ask", async () => {
    const socket = await connected(client(2));
    permissionService.setOverride("Learner", "copilot:access", "deny", "Admin");
    const ack = await ask(socket, { question: "q", contextType: "general" });
    assert.equal(ack.code, "PERMISSION_DENIED");
});

test("session evicted mid-stream: tokens keep flowing live (seq null) without crashing", async () => {
    h.fake.tokens = ["A", "B", "C"];
    h.fake.delayMs = 40;
    const socket = await connected(client(2));
    const done = collect(socket);
    await ask(socket, { question: "q", contextType: "general", sessionId: "evict-1" });
    await h.sleep(60);
    sessionStore.resetForTests(); // simulate expiry / eviction
    const events = await done;
    assert.equal(events.filter((e) => !e.isComplete).map((e) => e.token).join(""), "ABC");
    assert.equal(events.at(-1).isComplete, true);
    assert.equal(events.at(-1).seq, null);
});

test("provider failure -> copilot:error with a safe code", async () => {
    h.fake.mode = "status:429";
    const original = console.error;
    console.error = () => {};
    try {
        const socket = await connected(client(2));
        const done = collect(socket);
        await ask(socket, { question: "q", contextType: "general", sessionId: "err-1" });
        const events = await done;
        assert.deepEqual(events.at(-1).error, { sessionId: "err-1", code: "COPILOT_PROVIDER_BUSY", message: "Copilot is busy. Please try again shortly." });
    } finally {
        console.error = original;
    }
});
