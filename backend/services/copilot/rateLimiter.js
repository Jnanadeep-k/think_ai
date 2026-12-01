/*
 * Fixed-window rate limiter shared by the copilot HTTP routes and the
 * Socket.IO namespace, so a user's quota is the same on both transports.
 * In-memory: per backend instance.
 */
class RateLimiter {
    /** @param {{ limit: number, windowMs: number }} options */
    constructor({ limit, windowMs }) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.buckets = new Map(); // key -> { count, resetAt }
    }

    /** Consumes one unit. Returns { allowed, remaining, retryAfterMs, limit }. */
    hit(key) {
        const now = Date.now();
        let bucket = this.buckets.get(key);
        if (!bucket || bucket.resetAt <= now) {
            bucket = { count: 0, resetAt: now + this.windowMs };
            this.buckets.set(key, bucket);
        }
        if (bucket.count >= this.limit) {
            return { allowed: false, remaining: 0, retryAfterMs: bucket.resetAt - now, limit: this.limit };
        }
        bucket.count += 1;
        if (this.buckets.size > 10000) this.sweep(now);
        return { allowed: true, remaining: this.limit - bucket.count, retryAfterMs: 0, limit: this.limit };
    }

    sweep(now = Date.now()) {
        for (const [key, bucket] of this.buckets) if (bucket.resetAt <= now) this.buckets.delete(key);
    }

    reset() {
        this.buckets.clear();
    }
}

const num = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

// Limits are read once at startup (override via env).
const limiters = {
    chat: new RateLimiter({ limit: num(process.env.COPILOT_CHAT_LIMIT, 20), windowMs: num(process.env.COPILOT_CHAT_WINDOW_MS, 60000) }),
    hint: new RateLimiter({ limit: num(process.env.COPILOT_HINT_LIMIT, 5), windowMs: num(process.env.COPILOT_HINT_WINDOW_MS, 10 * 60000) }),
    generate: new RateLimiter({ limit: num(process.env.COPILOT_GENERATE_LIMIT, 10), windowMs: num(process.env.COPILOT_GENERATE_WINDOW_MS, 60000) }),
};

module.exports = { RateLimiter, limiters };
