// J7: access tokens revoked by logout.
//
// Auth middleware runs synchronously on every request, so revocations live in
// memory (checked with a Map lookup) and are mirrored to the
// RevokedAccessToken table. Other instances pick up revocations from the
// table within SYNC_MS; this instance sees its own logouts immediately.
const prisma = require("../config/database");

const SYNC_MS = Number(process.env.TOKEN_REVOCATION_SYNC_MS) || 30_000;

/** jti -> expiry time in ms */
const revoked = new Map();
let syncTimer = null;
let lastSync = 0;

function prune(now = Date.now()) {
    for (const [jti, exp] of revoked) if (exp <= now) revoked.delete(jti);
}

/** Loads unexpired revocations from the database and drops expired rows. */
async function syncFromDatabase() {
    lastSync = Date.now();
    try {
        const now = new Date();
        const rows = await prisma.revokedAccessToken.findMany({
            where: { expiresAt: { gt: now } },
            select: { jti: true, expiresAt: true },
        });
        for (const row of rows) revoked.set(row.jti, row.expiresAt.getTime());
        await prisma.revokedAccessToken.deleteMany({ where: { expiresAt: { lte: now } } });
    } catch (error) {
        // The in-memory list still works; try again on the next tick.
        if (process.env.NODE_ENV !== "test") console.warn(`[auth] revocation sync failed: ${error.message}`);
    }
    prune();
}

function ensureSync() {
    if (syncTimer || process.env.TOKEN_REVOCATION_SYNC === "off") return;
    syncTimer = setInterval(syncFromDatabase, SYNC_MS);
    syncTimer.unref?.();
    syncFromDatabase();
}

/**
 * True when the token with this jti was revoked by logout.
 * @param {string|undefined} jti
 */
function isRevoked(jti) {
    if (!jti) return false;
    ensureSync();
    const exp = revoked.get(jti);
    if (exp === undefined) return false;
    if (exp <= Date.now()) {
        revoked.delete(jti);
        return false;
    }
    return true;
}

/**
 * Revokes an access token until it would have expired anyway.
 * @param {string} jti
 * @param {number} expSeconds JWT `exp` claim (seconds since epoch)
 */
async function revoke(jti, expSeconds) {
    if (!jti) return;
    const expiresAt = new Date((Number(expSeconds) || Math.floor(Date.now() / 1000) + 86400) * 1000);
    revoked.set(jti, expiresAt.getTime());
    try {
        await prisma.revokedAccessToken.upsert({
            where: { jti },
            update: {},
            create: { jti, expiresAt },
        });
    } catch (error) {
        console.warn(`[auth] could not persist revocation: ${error.message}`);
    }
}

/** Test helper: clears the in-memory list and stops the sync timer. */
function _reset() {
    revoked.clear();
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = null;
    lastSync = 0;
}

module.exports = { isRevoked, revoke, syncFromDatabase, _reset, _state: () => ({ size: revoked.size, lastSync }) };
