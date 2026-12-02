/*
 * Copilot context provider.
 *
 * Builds the lesson context sent to the model with a question. This default
 * provider reads the lesson, its module and course from PostgreSQL. Patan's
 * TC-006 extraction pipeline (transcripts, notes, assessment chunks) can
 * replace it at runtime with setContextProvider().
 *
 * Security: learners only get context for lessons in courses they have an
 * active, unlocked enrollment in; staff can use any lesson.
 *
 * Caching: results are cached per lesson and keyed on the lesson's updatedAt,
 * so an edited lesson is never served stale; invalidateLesson() clears it.
 */
const prisma = require("../../config/database");
const { CopilotError } = require("./llmClient");

// ~4 characters per token keeps the payload safely under 4000 tokens.
const MAX_CONTEXT_CHARS = 12000;
const CACHE_TTL_MS = Number(process.env.COPILOT_CONTEXT_TTL_MS) || 10 * 60 * 1000;
const STAFF = new Set(["ADMIN", "SUPERADMIN", "INSTRUCTOR", "TA"]);

const cache = new Map(); // lessonId -> { version, context, expiresAt }
const stats = { hits: 0, misses: 0 };

const isStaff = (user) => STAFF.has(String(user?.role || "").toUpperCase());

function truncate(text, max) {
    if (!text) return "";
    return text.length > max ? `${text.slice(0, max)}\n[...truncated]` : text;
}

async function assertLessonAccess(user, courseId) {
    if (isStaff(user)) return;
    const enrollment = await prisma.enrollment.findFirst({
        where: {
            studentEmail: { equals: user.email, mode: "insensitive" },
            courseAccess: true,
            batch: { courseId },
        },
        select: { id: true },
    });
    if (!enrollment) {
        throw new CopilotError(403, "NOT_ENROLLED", "You need an active enrollment in this course to ask about it.");
    }
}

/** Default provider: lesson + module + course text. */
async function lessonContextProvider({ lessonId, user }) {
    const head = await prisma.lesson.findUnique({
        where: { id: lessonId },
        select: { id: true, updatedAt: true, module: { select: { courseId: true } } },
    });
    if (!head) throw new CopilotError(404, "LESSON_NOT_FOUND", "Lesson not found.");

    await assertLessonAccess(user, head.module.courseId);

    const version = head.updatedAt ? new Date(head.updatedAt).getTime() : 0;
    const cached = cache.get(lessonId);
    if (cached && cached.version === version && cached.expiresAt > Date.now()) {
        stats.hits += 1;
        return cached.context;
    }
    stats.misses += 1;

    const lesson = await prisma.lesson.findUnique({
        where: { id: lessonId },
        select: {
            title: true,
            description: true,
            content: true,
            module: { select: { title: true, course: { select: { title: true } } } },
        },
    });

    const context = truncate(
        [
            `Course: ${lesson.module?.course?.title || "Unknown course"}`,
            `Module: ${lesson.module?.title || "Unknown module"}`,
            `Lesson: ${lesson.title}`,
            lesson.description ? `Summary: ${lesson.description}` : "",
            lesson.content ? `Lesson content:\n${lesson.content}` : "",
        ].filter(Boolean).join("\n"),
        MAX_CONTEXT_CHARS
    );

    cache.set(lessonId, { version, context, expiresAt: Date.now() + CACHE_TTL_MS });
    return context;
}

let provider = lessonContextProvider;

/**
 * Returns the context text for a question, or "" when none applies.
 * @param {{ lessonId?: number, contextType: string, user: object }} input
 */
async function getContext({ lessonId, contextType, user }) {
    if (!lessonId) return "";
    return provider({ lessonId, contextType, user });
}

function invalidateLesson(lessonId) {
    cache.delete(Number(lessonId));
}

function setContextProvider(fn) {
    provider = fn || lessonContextProvider;
}

function getCacheStats() {
    return { ...stats, size: cache.size };
}

function resetForTests() {
    cache.clear();
    stats.hits = 0;
    stats.misses = 0;
    provider = lessonContextProvider;
}

module.exports = {
    getContext,
    invalidateLesson,
    setContextProvider,
    getCacheStats,
    resetForTests,
    MAX_CONTEXT_CHARS,
};
