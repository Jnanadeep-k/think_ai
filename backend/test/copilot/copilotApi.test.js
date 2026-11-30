/*
 * TC-014: integration tests for the copilot HTTP API (TC-003).
 * Covers streaming format, RBAC, rate limiting, context extraction + cache
 * hit/miss, hint safety, generate, provider error mapping and secrets.
 *
 *   node --test test/copilot/
 */
const h = require("./harness");
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

const copilotRoutes = require("../../routes/copilotRoutes");
const permissionService = require("../../services/permissionService");
const contextService = require("../../services/copilot/contextService");
const { limiters } = require("../../services/copilot/rateLimiter");
const secrets = require("../../config/secrets");
const { sanitizeHint } = require("../../services/copilot/copilotService");

let fakeServer;
let base;
let apiServer;

test.before(async () => {
    fakeServer = await h.startFakeOpenAI();
    const app = express();
    app.use(express.json());
    app.use("/api/copilot", copilotRoutes);
    app.use((err, req, res, next) => res.status(err.status || 500).json({ success: false, code: err.code, message: err.message }));
    apiServer = http.createServer(app);
    await new Promise((r) => apiServer.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${apiServer.address().port}`;
});

test.after(() => {
    apiServer.close();
    fakeServer.close();
});

test.beforeEach(() => {
    h.resetFake();
    permissionService.resetForTests();
    contextService.resetForTests();
    Object.values(limiters).forEach((l) => l.reset());
    secrets.setSecretFetcherForTests(null);
    delete process.env.COPILOT_SECRET_ID;
    process.env.OPENAI_API_KEY = "sk-test-not-a-real-key-copilot";
});

const post = (path, body, { user, headers = {} } = {}) =>
    fetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(user ? h.auth(user) : {}), ...headers },
        body: JSON.stringify(body),
    });

const chat = (body, opts) => post("/api/copilot/chat", { contextType: "general", question: "What is a closure?", ...body }, opts);

// ---------------------------------------------------------------- streaming
test("chat streams SSE: meta, ordered tokens, done with token count and latency", async () => {
    const res = await chat({}, { user: 2 });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    assert.ok(res.headers.get("x-request-id"));
    assert.match(res.headers.get("trailer"), /X-Token-Count/);

    const events = h.parseSse(await res.text());
    assert.equal(events[0].event, "meta");
    assert.equal(events[0].data.contextType, "general");
    assert.ok(events[0].data.sessionId);

    const tokens = events.filter((e) => e.event === "token");
    assert.deepEqual(tokens.map((t) => t.data.token), ["Hel", "lo", " world"]);
    assert.deepEqual(tokens.map((t) => t.data.index), [0, 1, 2]);

    const done = events.at(-1);
    assert.equal(done.event, "done");
    assert.equal(done.data.tokenCount, 3);
    assert.equal(done.data.promptTokens, 42);
    assert.equal(typeof done.data.latencyMs, "number");
    assert.equal(typeof done.data.firstTokenLatencyMs, "number");
});

test("chat sends the key server-side only and never echoes it", async () => {
    const res = await chat({}, { user: 2 });
    const text = await res.text();
    assert.ok(!text.includes("sk-test-not-a-real-key-copilot"));
    assert.equal(h.fake.requests[0].auth, "Bearer sk-test-not-a-real-key-copilot");
    assert.equal(h.fake.requests[0].body.stream, true);
    assert.equal(h.fake.requests[0].body.model, "gpt-4o-mini");
});

test("chat JSON mode returns X-Token-Count and X-Latency-Ms headers", async () => {
    const res = await chat({ stream: false, sessionId: "s-json" }, { user: 2 });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-token-count"), "3");
    assert.match(res.headers.get("x-latency-ms"), /^\d+$/);
    const body = await res.json();
    assert.equal(body.data.answer, "Hello world");
    assert.equal(body.data.sessionId, "s-json");
});

test("Accept: application/json selects JSON mode", async () => {
    const res = await chat({}, { user: 2, headers: { Accept: "application/json" } });
    assert.match(res.headers.get("content-type"), /application\/json/);
    assert.equal((await res.json()).data.answer, "Hello world");
});

test("token count falls back to streamed chunks when the provider sends no usage", async () => {
    h.fake.usage = null;
    const events = h.parseSse(await (await chat({}, { user: 2 })).text());
    assert.equal(events.at(-1).data.tokenCount, 3);
    assert.equal(events.at(-1).data.promptTokens, null);
});

// ---------------------------------------------------------------- RBAC
test("RBAC: no token -> 401", async () => {
    assert.equal((await chat({})).status, 401);
});

test("RBAC: every standard role inherits copilot:access", async () => {
    for (const id of [1, 2, 4, 5]) {
        const res = await chat({ stream: false }, { user: id });
        assert.equal(res.status, 200, `user ${id}`);
    }
});

test("RBAC: role without copilot:access -> 403 PERMISSION_DENIED", async () => {
    const res = await chat({}, { user: 6 }); // Moderator: outside hierarchy, no grant
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "PERMISSION_DENIED");
    assert.equal(h.fake.requests.length, 0);
});

test("RBAC: denying Learner via override blocks learners but not TAs", async () => {
    permissionService.setOverride("Learner", "copilot:access", "deny", "Admin");
    assert.equal((await chat({ stream: false }, { user: 2 })).status, 403);
    assert.equal((await chat({ stream: false }, { user: 5 })).status, 200);
});

// ---------------------------------------------------------------- validation
test("validation: missing question / bad contextType / bad lessonId -> 400", async () => {
    let res = await post("/api/copilot/chat", { contextType: "general" }, { user: 2 });
    assert.equal(res.status, 400);
    res = await chat({ contextType: "nope" }, { user: 2 });
    assert.equal((await res.json()).code, "VALIDATION_ERROR");
    res = await chat({ lessonId: -1 }, { user: 2 });
    assert.equal(res.status, 400);
    res = await chat({ question: "x".repeat(2001) }, { user: 2 });
    assert.equal(res.status, 400);
});

// ---------------------------------------------------------------- rate limit
test("rate limit: 429 with Retry-After after the per-user limit", async () => {
    const limit = Number(process.env.COPILOT_CHAT_LIMIT);
    for (let i = 0; i < limit; i += 1) {
        const ok = await chat({ stream: false }, { user: 2 });
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get("ratelimit-remaining"), String(limit - i - 1));
    }
    const res = await chat({ stream: false }, { user: 2 });
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) >= 1);
    assert.equal((await res.json()).code, "RATE_LIMITED");
    // other users are unaffected
    assert.equal((await chat({ stream: false }, { user: 5 })).status, 200);
});

// ---------------------------------------------------------------- context
test("context: lesson content is sent to the model for an enrolled learner", async () => {
    const res = await chat({ contextType: "lesson", lessonId: 10, stream: false }, { user: 2 });
    assert.equal(res.status, 200);
    const messages = h.fake.requests[0].body.messages;
    const context = messages.find((m) => m.role === "system" && m.content.includes("Context for this question"));
    assert.match(context.content, /A closure captures variables/);
    assert.match(context.content, /Course: JavaScript Basics/);
    assert.equal(messages.at(-1).role, "user");
});

test("context: learner not enrolled -> 403 NOT_ENROLLED (plain JSON, no stream)", async () => {
    const res = await chat({ contextType: "lesson", lessonId: 10 }, { user: 3 });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "NOT_ENROLLED");
    assert.equal(h.fake.requests.length, 0);
});

test("context: staff may use any lesson; unknown lesson -> 404", async () => {
    assert.equal((await chat({ lessonId: 10, stream: false }, { user: 5 })).status, 200);
    const res = await chat({ lessonId: 999 }, { user: 1 });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).code, "LESSON_NOT_FOUND");
});

test("context: payload is capped below ~4000 tokens", async () => {
    await chat({ lessonId: 11, stream: false }, { user: 1 });
    const context = h.fake.requests[0].body.messages.find((m) => m.content.includes("Context for this question"));
    assert.ok(context.content.length < contextService.MAX_CONTEXT_CHARS + 500);
    assert.match(context.content, /\[\.\.\.truncated\]/);
});

test("context cache: miss then hit; updatedAt change and invalidateLesson force a reload", async () => {
    const before = h.dbCalls.lessonFull;
    await chat({ lessonId: 10, stream: false }, { user: 1 });
    await chat({ lessonId: 10, stream: false }, { user: 1 });
    assert.deepEqual(
        { hits: contextService.getCacheStats().hits, misses: contextService.getCacheStats().misses },
        { hits: 1, misses: 1 }
    );
    assert.equal(h.dbCalls.lessonFull - before, 1);

    h.lessons[10].updatedAt = new Date("2026-11-20T00:00:00Z"); // lesson edited
    await chat({ lessonId: 10, stream: false }, { user: 1 });
    assert.equal(contextService.getCacheStats().misses, 2);

    contextService.invalidateLesson(10);
    await chat({ lessonId: 10, stream: false }, { user: 1 });
    assert.equal(contextService.getCacheStats().misses, 3);
});

test("context provider is pluggable (TC-006 pipeline hook)", async () => {
    contextService.setContextProvider(async ({ lessonId }) => `PIPELINE CONTEXT ${lessonId}`);
    await chat({ lessonId: 10, stream: false }, { user: 2 });
    assert.ok(h.fake.requests[0].body.messages.some((m) => m.content.includes("PIPELINE CONTEXT 10")));
});

// ---------------------------------------------------------------- hint
test("hint: long code from the model is removed (never a full solution)", async () => {
    h.fake.tokens = ["Check your loop bounds.\n", "```python\n", "def solve(n):\n    total = 0\n    for i in range(n):\n        total += i\n    return total\n", "```"];
    const res = await post("/api/copilot/hint", { code: "def solve(n): pass", sessionId: "c-1" }, { user: 2 });
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.equal(data.redacted, true);
    assert.ok(!data.hint.includes("def solve"));
    assert.match(data.hint, /Check your loop bounds/);
    assert.match(data.hint, /never include a full solution/);
});

test("hint: system prompt forbids full solutions and includes code + error", async () => {
    await post("/api/copilot/hint", { code: "print(x)", errorOutput: "NameError: x", language: "python", sessionId: "c-2" }, { user: 2 });
    const [system, user] = h.fake.requests[0].body.messages;
    assert.match(system.content, /NEVER write the full or corrected solution/);
    assert.match(user.content, /print\(x\)/);
    assert.match(user.content, /NameError: x/);
});

test("hint: rate limited per session, other sessions unaffected", async () => {
    const limit = Number(process.env.COPILOT_HINT_LIMIT);
    for (let i = 0; i < limit; i += 1) {
        assert.equal((await post("/api/copilot/hint", { code: "x", sessionId: "s-a" }, { user: 2 })).status, 200);
    }
    assert.equal((await post("/api/copilot/hint", { code: "x", sessionId: "s-a" }, { user: 2 })).status, 429);
    assert.equal((await post("/api/copilot/hint", { code: "x", sessionId: "s-b" }, { user: 2 })).status, 200);
});

test("hint: sessionId and code are required", async () => {
    assert.equal((await post("/api/copilot/hint", { code: "x" }, { user: 2 })).status, 400);
    assert.equal((await post("/api/copilot/hint", { sessionId: "a" }, { user: 2 })).status, 400);
});

test("sanitizeHint keeps short inline snippets", () => {
    assert.deepEqual(sanitizeHint("Try `i <= n`.\n```js\nfor (;;) {}\n```"), { hint: "Try `i <= n`.\n```js\nfor (;;) {}\n```", redacted: false });
    assert.equal(sanitizeHint("```\n" + "a\n".repeat(10)).redacted, true); // unterminated block
});

// ---------------------------------------------------------------- generate
test("generate: instructors get an AI-drafted draft; learners are forbidden", async () => {
    h.fake.tokens = ["1. What is REST?"];
    const ok = await post("/api/copilot/generate", { topic: "REST APIs", contentType: "quiz" }, { user: 4 });
    assert.equal(ok.status, 200);
    const { data } = await ok.json();
    assert.equal(data.aiDrafted, true);
    assert.equal(data.contentType, "quiz");
    assert.equal(data.draft, "1. What is REST?");
    assert.match(h.fake.requests[0].body.messages[0].content, /multiple-choice/);

    assert.equal((await post("/api/copilot/generate", { topic: "REST APIs", contentType: "quiz" }, { user: 2 })).status, 403);
    assert.equal((await post("/api/copilot/generate", { topic: "x", contentType: "poem" }, { user: 4 })).status, 400);
});

// ---------------------------------------------------------------- provider errors
for (const [providerStatus, status, code] of [
    [401, 502, "COPILOT_PROVIDER_AUTH"],
    [429, 503, "COPILOT_PROVIDER_BUSY"],
    [500, 502, "COPILOT_PROVIDER_ERROR"],
]) {
    test(`provider HTTP ${providerStatus} -> ${status} ${code} without leaking details`, async () => {
        h.fake.mode = `status:${providerStatus}`;
        const original = console.error;
        console.error = () => {};
        try {
            const res = await chat({}, { user: 2 });
            const raw = await res.text();
            assert.equal(res.status, status);
            assert.equal(JSON.parse(raw).code, code);
            assert.ok(!raw.includes("sk-test") && !raw.includes("Incorrect API key"));
        } finally {
            console.error = original;
        }
    });
}

test("not configured -> 503 COPILOT_NOT_CONFIGURED", async () => {
    delete process.env.OPENAI_API_KEY;
    const res = await chat({}, { user: 2 });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "COPILOT_NOT_CONFIGURED");
});

test("provider stream dropping mid-answer -> SSE error event", async () => {
    h.fake.mode = "midstream-error";
    const events = h.parseSse(await (await chat({}, { user: 2 })).text());
    assert.equal(events.find((e) => e.event === "token").data.token, "Hel");
    assert.equal(events.at(-1).event, "error");
    assert.equal(events.at(-1).data.code, "COPILOT_PROVIDER_ERROR");
});

test("unreachable provider -> 502 COPILOT_PROVIDER_UNREACHABLE", async () => {
    const saved = process.env.OPENAI_BASE_URL;
    process.env.OPENAI_BASE_URL = "http://127.0.0.1:1/v1";
    const original = console.error;
    console.error = () => {};
    try {
        const res = await chat({ stream: false }, { user: 2 });
        assert.equal(res.status, 502);
        assert.equal((await res.json()).code, "COPILOT_PROVIDER_UNREACHABLE");
    } finally {
        console.error = original;
        process.env.OPENAI_BASE_URL = saved;
    }
});

// ---------------------------------------------------------------- secrets (TC-002 consumer)
test("secrets: key is read from Secrets Manager (JSON secret) and cached", async () => {
    delete process.env.OPENAI_API_KEY;
    process.env.COPILOT_SECRET_ID = "thinkz/copilot";
    let calls = 0;
    secrets.setSecretFetcherForTests(async (id) => {
        calls += 1;
        assert.equal(id, "thinkz/copilot");
        return JSON.stringify({ OPENAI_API_KEY: "sk-from-secrets-manager" });
    });
    await chat({ stream: false }, { user: 2 });
    await chat({ stream: false }, { user: 2 });
    assert.equal(h.fake.requests[0].auth, "Bearer sk-from-secrets-manager");
    assert.equal(calls, 1);
});

test("secrets: plain-string secret is used as the key", async () => {
    process.env.COPILOT_SECRET_ID = "thinkz/copilot-plain";
    secrets.setSecretFetcherForTests(async () => "sk-plain-secret");
    await chat({ stream: false }, { user: 2 });
    assert.equal(h.fake.requests[0].auth, "Bearer sk-plain-secret");
});

test("secrets: Secrets Manager failure -> 502, missing SDK -> 503", async () => {
    const original = console.error;
    console.error = () => {};
    try {
        process.env.COPILOT_SECRET_ID = "thinkz/copilot";
        secrets.setSecretFetcherForTests(async () => { throw new Error("AccessDenied"); });
        let res = await chat({ stream: false }, { user: 2 });
        assert.equal(res.status, 502);
        assert.equal((await res.json()).code, "COPILOT_SECRET_UNAVAILABLE");

        secrets.setSecretFetcherForTests(null); // real fetcher; SDK not installed
        res = await chat({ stream: false }, { user: 2 });
        assert.equal(res.status, 503);
    } finally {
        console.error = original;
    }
});
