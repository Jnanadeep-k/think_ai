/*
 * Thinkz Copilot HTTP API (TC-003, documented for TC-018).
 *
 * Every route: strict JWT auth -> RBAC "copilot:access" (403) -> rate limit
 * (429) -> input validation (400) -> provider call.
 */
const express = require("express");
const crypto = require("crypto");
const { z } = require("zod");

const { authenticateToken, authorizeRoles } = require("../middleware/lmsLegacyAccess");
const requirePermission = require("../middleware/requirePermission");
const copilot = require("../services/copilot/copilotService");
const { CopilotError } = require("../services/copilot/llmClient");
const { limiters } = require("../services/copilot/rateLimiter");

const router = express.Router();

// ------------------------------------------------------------
// Validation
// ------------------------------------------------------------
const sessionId = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "sessionId may contain letters, digits, _ and - only");

const chatSchema = z.object({
    question: z.string().trim().min(1, "question is required").max(2000, "question must be at most 2000 characters"),
    contextType: z.enum(copilot.CONTEXT_TYPES, { message: `contextType must be one of: ${copilot.CONTEXT_TYPES.join(", ")}` }),
    lessonId: z.coerce.number().int().positive("lessonId must be a positive integer").optional(),
    sessionId: sessionId.optional(),
    stream: z.boolean().optional(),
});

const hintSchema = z.object({
    code: z.string().min(1, "code is required").max(20000, "code must be at most 20000 characters"),
    errorOutput: z.string().max(5000).optional(),
    question: z.string().max(4000).optional(),
    language: z.string().max(40).optional(),
    sessionId,
});

const generateSchema = z.object({
    topic: z.string().trim().min(3, "topic must be at least 3 characters").max(300),
    contentType: z.enum(copilot.DRAFT_TYPES, { message: `contentType must be one of: ${copilot.DRAFT_TYPES.join(", ")}` }),
});

const validate = (schema) => (req, res, next) => {
    const result = schema.safeParse(req.body ?? {});
    if (!result.success) {
        return res.status(400).json({ success: false, code: "VALIDATION_ERROR", message: result.error.issues[0].message });
    }
    req.input = result.data;
    return next();
};

// ------------------------------------------------------------
// Rate limiting (shared with the Socket.IO namespace)
// ------------------------------------------------------------
const rateLimit = (name, keyOf) => (req, res, next) => {
    const result = limiters[name].hit(keyOf(req));
    res.setHeader("RateLimit-Limit", String(result.limit));
    res.setHeader("RateLimit-Remaining", String(result.remaining));
    if (!result.allowed) {
        const retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
        res.setHeader("Retry-After", String(retryAfter));
        return res.status(429).json({
            success: false,
            code: "RATE_LIMITED",
            message: "Too many copilot requests. Please wait and try again.",
            retryAfterSeconds: retryAfter,
        });
    }
    return next();
};
const byUser = (req) => `user:${req.lmsUser.id}`;
const bySession = (req) => `user:${req.lmsUser.id}:session:${req.input.sessionId}`;

const gate = [authenticateToken, requirePermission("copilot:access")];

function sendError(res, error) {
    if (error instanceof CopilotError) {
        return res.status(error.status === 499 ? 400 : error.status).json({ success: false, code: error.code, message: error.message });
    }
    console.error("[copilot] unexpected error:", error);
    return res.status(500).json({ success: false, code: "COPILOT_INTERNAL_ERROR", message: "Copilot request failed." });
}

const wantsStream = (req) =>
    req.input.stream !== undefined ? req.input.stream : !/application\/json/.test(req.headers.accept || "") || /text\/event-stream/.test(req.headers.accept || "");

/**
 * @swagger
 * tags:
 *   name: Copilot
 *   description: |
 *     Thinkz AI Copilot. All endpoints require a Bearer JWT and the
 *     `copilot:access` RBAC permission (granted to Learner and inherited by
 *     TA, Instructor and Admin; can be overridden per role).
 *     Rate limits (per user unless noted): chat 20/min, hint 5 per 10 min per
 *     session, generate 10/min. Exceeding a limit returns 429 with a
 *     Retry-After header.
 */

/**
 * @swagger
 * /api/copilot/chat:
 *   post:
 *     summary: Ask the copilot a question (streams tokens via Server-Sent Events)
 *     tags: [Copilot]
 *     security:
 *       - bearerAuth: []
 *     description: |
 *       Streams the answer as `text/event-stream` by default. Events:
 *       `meta` {requestId, sessionId, contextType}, `token` {token, index},
 *       `done` {tokenCount, promptTokens, completionTokens, latencyMs, firstTokenLatencyMs},
 *       `error` {code, message}. Token count and latency are also sent as HTTP
 *       trailers `X-Token-Count`, `X-Latency-Ms`, `X-First-Token-Ms`.
 *       Send `"stream": false` (or `Accept: application/json`) for a single JSON
 *       response with `X-Token-Count` / `X-Latency-Ms` headers.
 *       When `lessonId` is given, learners must be enrolled in that course.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [question, contextType]
 *             properties:
 *               question: { type: string, maxLength: 2000, example: "Why does my loop run one time too many?" }
 *               contextType: { type: string, enum: [lesson, code, forum, dashboard, instructor, general], example: lesson }
 *               lessonId: { type: integer, example: 1 }
 *               sessionId: { type: string, example: "player-42" }
 *               stream: { type: boolean, default: true }
 *           example:
 *             question: "Can you explain this lesson's main idea in simple words?"
 *             contextType: lesson
 *             lessonId: 1
 *     responses:
 *       200:
 *         description: Streamed answer (text/event-stream) or JSON when stream=false
 *         headers:
 *           X-Token-Count: { description: "Completion tokens (header in JSON mode, trailer in stream mode)", schema: { type: integer } }
 *           X-Latency-Ms: { description: "Total latency in ms", schema: { type: integer } }
 *         content:
 *           text/event-stream:
 *             example: "event: token\ndata: {\"token\":\"Hello\",\"index\":0}\n\nevent: done\ndata: {\"tokenCount\":42,\"latencyMs\":1830}\n\n"
 *           application/json:
 *             example: { success: true, data: { answer: "...", tokenCount: 42, latencyMs: 1830, sessionId: "player-42" } }
 *       400: { description: Invalid input }
 *       401: { description: Missing or invalid token }
 *       403: { description: "Role lacks copilot:access, or learner not enrolled in the lesson's course" }
 *       429: { description: Rate limit exceeded (see Retry-After) }
 *       503: { description: Copilot not configured or provider busy }
 */
router.post("/chat", ...gate, rateLimit("chat", byUser), validate(chatSchema), async (req, res) => {
    const requestId = crypto.randomUUID();
    const session = req.input.sessionId || crypto.randomUUID();
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });

    if (!wantsStream(req)) {
        try {
            const result = await copilot.streamAnswer({ user: req.lmsUser, input: req.input, signal: controller.signal });
            res.setHeader("X-Request-Id", requestId);
            res.setHeader("X-Token-Count", String(result.tokenCount));
            res.setHeader("X-Latency-Ms", String(result.latencyMs));
            return res.json({ success: true, data: { ...result, sessionId: session, requestId } });
        } catch (error) {
            return sendError(res, error);
        }
    }

    // Context errors (404/403) should be plain HTTP errors, so resolve the
    // context-dependent part lazily: headers are only sent with the first event.
    let headersSent = false;
    const openStream = () => {
        if (headersSent) return;
        headersSent = true;
        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
            "X-Request-Id": requestId,
            Trailer: "X-Token-Count, X-Latency-Ms, X-First-Token-Ms",
        });
        send("meta", { requestId, sessionId: session, contextType: req.input.contextType });
    };
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    try {
        const result = await copilot.streamAnswer({
            user: req.lmsUser,
            input: req.input,
            signal: controller.signal,
            onToken: (token, index) => {
                openStream();
                send("token", { token, index });
            },
        });
        openStream();
        const { answer, ...stats } = result;
        send("done", { ...stats, sessionId: session });
        res.addTrailers({
            "X-Token-Count": String(result.tokenCount),
            "X-Latency-Ms": String(result.latencyMs),
            "X-First-Token-Ms": String(result.firstTokenLatencyMs ?? ""),
        });
        return res.end();
    } catch (error) {
        if (!headersSent) return sendError(res, error);
        if (!res.writableEnded) {
            const safe = error instanceof CopilotError ? error : new CopilotError(500, "COPILOT_INTERNAL_ERROR", "Copilot request failed.");
            send("error", { code: safe.code, message: safe.message });
            return res.end();
        }
    }
});

/**
 * @swagger
 * /api/copilot/hint:
 *   post:
 *     summary: Get a hint for a coding exercise (never a full solution)
 *     tags: [Copilot]
 *     security:
 *       - bearerAuth: []
 *     description: |
 *       Returns guidance only. Any code block longer than 3 lines is removed
 *       from the hint (`redacted: true`). Rate limited to 5 hints per 10 minutes
 *       per `sessionId`.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code, sessionId]
 *             properties:
 *               code: { type: string, example: "for i in range(1, len(nums)):\n    total += nums[i]" }
 *               errorOutput: { type: string, example: "AssertionError: expected 6, got 5" }
 *               question: { type: string, example: "Return the sum of the list." }
 *               language: { type: string, example: python }
 *               sessionId: { type: string, example: "challenge-7" }
 *     responses:
 *       200:
 *         description: Hint
 *         content:
 *           application/json:
 *             example: { success: true, data: { hint: "Check where your loop starts: is the first element included?", redacted: false, tokenCount: 18, latencyMs: 950 } }
 *       400: { description: Invalid input }
 *       401: { description: Missing or invalid token }
 *       403: { description: Role lacks copilot:access }
 *       429: { description: Hint limit for this session exceeded }
 */
router.post("/hint", ...gate, validate(hintSchema), rateLimit("hint", bySession), async (req, res) => {
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    try {
        const result = await copilot.generateHint({ ...req.input, signal: controller.signal });
        res.setHeader("X-Latency-Ms", String(result.latencyMs));
        if (result.tokenCount !== null) res.setHeader("X-Token-Count", String(result.tokenCount));
        return res.json({ success: true, data: result });
    } catch (error) {
        return sendError(res, error);
    }
});

/**
 * @swagger
 * /api/copilot/generate:
 *   post:
 *     summary: Generate an instructor content draft (Instructor/Admin)
 *     tags: [Copilot]
 *     security:
 *       - bearerAuth: []
 *     description: |
 *       Requires role Instructor or Admin in addition to `copilot:access`.
 *       Output is always tagged `aiDrafted: true` for review before saving.
 *       Rate limited to 10 per minute per user.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [topic, contentType]
 *             properties:
 *               topic: { type: string, example: "Introduction to REST APIs" }
 *               contentType: { type: string, enum: [lesson, quiz, summary, assignment], example: quiz }
 *     responses:
 *       200:
 *         description: Draft
 *         content:
 *           application/json:
 *             example: { success: true, data: { draft: "1. What does REST stand for? ...", contentType: quiz, aiDrafted: true, tokenCount: 410, latencyMs: 5200 } }
 *       400: { description: Invalid input }
 *       401: { description: Missing or invalid token }
 *       403: { description: Not an Instructor/Admin, or role lacks copilot:access }
 *       429: { description: Rate limit exceeded }
 */
router.post(
    "/generate",
    ...gate,
    authorizeRoles("Admin", "Instructor"),
    rateLimit("generate", byUser),
    validate(generateSchema),
    async (req, res) => {
        const controller = new AbortController();
        res.on("close", () => { if (!res.writableEnded) controller.abort(); });
        try {
            const result = await copilot.generateDraft({ ...req.input, signal: controller.signal });
            res.setHeader("X-Latency-Ms", String(result.latencyMs));
            if (result.tokenCount !== null) res.setHeader("X-Token-Count", String(result.tokenCount));
            return res.json({ success: true, data: result });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

module.exports = router;
