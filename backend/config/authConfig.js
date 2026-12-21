/*
 * Single source of truth for API token signing/verification.
 *
 * Every component that issues or verifies user JWTs must use getTokenSecret()
 * so tokens from /api/auth/login work on every route (legacy, LMS, forum,
 * studio, sockets). There is deliberately no hard-coded fallback secret.
 */

const TOKEN_ALGORITHM = "HS256";

function getTokenSecret() {
    return process.env.ACCESS_TOKEN_SECRET || process.env.JWT_SECRET || null;
}

/**
 * Demo/mock identity headers (x-demo-role, x-demo-user-id) let a caller claim
 * any role without a token. They are honoured ONLY when ALLOW_DEMO_AUTH=true,
 * which must never be set in production.
 */
function isDemoAuthEnabled() {
    return process.env.ALLOW_DEMO_AUTH === "true";
}

/**
 * Verifies a user access token and rejects tokens revoked by logout (J7).
 * Throws on an invalid, expired or revoked token; returns the claims otherwise.
 * @param {string} token
 * @param {string} [secret]
 */
function verifyAccessToken(token, secret = getTokenSecret()) {
    const jwt = require("jsonwebtoken");
    const claims = jwt.verify(token, secret, { algorithms: [TOKEN_ALGORITHM] });
    if (claims && claims.jti && require("../services/accessTokenRevocation").isRevoked(claims.jti)) {
        const error = new Error("Token has been revoked");
        error.name = "TokenRevokedError";
        throw error;
    }
    return claims;
}

module.exports = { TOKEN_ALGORITHM, getTokenSecret, isDemoAuthEnabled, verifyAccessToken };
