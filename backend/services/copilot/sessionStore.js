/*
 * In-memory buffer of streamed copilot tokens per session (TC-004).
 *
 * Every token gets a sequence number. A client that reconnects sends the last
 * seq it received and the server replays everything after it. Sessions expire
 * after COPILOT_SESSION_TTL_MS (default 10 minutes) and belong to one user.
 */
const TTL_MS = Number(process.env.COPILOT_SESSION_TTL_MS) || 10 * 60 * 1000;
const MAX_SESSIONS = 5000;

const sessions = new Map(); // sessionId -> { userId, chunks: [{seq, token}], complete, summary, expiresAt }

function sweep(now = Date.now()) {
    for (const [id, s] of sessions) if (s.expiresAt <= now) sessions.delete(id);
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
}

/** Starts (or restarts) a session for a new question. */
function start(sessionId, userId) {
    sweep();
    const session = { userId: String(userId), chunks: [], complete: false, summary: null, expiresAt: Date.now() + TTL_MS };
    sessions.set(sessionId, session);
    return session;
}

function append(sessionId, token) {
    const s = sessions.get(sessionId);
    if (!s) return null;
    const chunk = { seq: s.chunks.length + 1, token };
    s.chunks.push(chunk);
    s.expiresAt = Date.now() + TTL_MS;
    return chunk;
}

function finish(sessionId, summary) {
    const s = sessions.get(sessionId);
    if (!s) return null;
    s.complete = true;
    s.summary = summary || null;
    return { seq: s.chunks.length + 1 };
}

/** Session if it exists and belongs to userId, else null. */
function get(sessionId, userId) {
    const s = sessions.get(sessionId);
    if (!s || s.expiresAt <= Date.now()) return null;
    if (String(userId) !== s.userId) return null;
    return s;
}

/** Chunks with seq > lastSeq. */
function since(sessionId, userId, lastSeq = 0) {
    const s = get(sessionId, userId);
    if (!s) return null;
    return { chunks: s.chunks.filter((c) => c.seq > lastSeq), complete: s.complete, summary: s.summary, total: s.chunks.length };
}

function isActive(sessionId) {
    const s = sessions.get(sessionId);
    return Boolean(s && !s.complete);
}

function resetForTests() {
    sessions.clear();
}

module.exports = { start, append, finish, get, since, isActive, resetForTests };
