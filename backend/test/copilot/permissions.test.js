/*
 * TC-014 coverage for TC-013 (copilot:access in the RBAC matrix) and
 * TC-018 (OpenAPI documentation of the copilot endpoints).
 */
const h = require("./harness");
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const express = require("express");
const jwt = require("jsonwebtoken");

const permissionService = require("../../services/permissionService");
const auditLog = require("../../services/auditLogService");
const requirePermission = require("../../middleware/requirePermission");

test.beforeEach(() => permissionService.resetForTests());

// ---------------------------------------------------------------- inheritance
test("copilot:access is in the matrix, granted to Learner and inherited upward", () => {
    assert.ok(permissionService.PERMISSIONS.includes("copilot:access"));
    assert.deepEqual(permissionService.resolve("Learner", "copilot:access"), { allowed: true, source: "direct" });
    for (const role of ["TA", "Instructor", "Admin"]) {
        assert.deepEqual(permissionService.resolve(role, "copilot:access"), { allowed: true, source: "inherited", from: "Learner" });
    }
    assert.equal(permissionService.hasPermission("Moderator", "copilot:access"), false); // outside hierarchy
});

test("role names are normalized (ADMIN, superadmin, ta) and unknowns are denied", () => {
    assert.equal(permissionService.hasPermission("ADMIN", "copilot:access"), true);
    assert.equal(permissionService.hasPermission("superadmin", "copilot:access"), true);
    assert.equal(permissionService.hasPermission("ta", "copilot:access"), true);
    assert.equal(permissionService.hasPermission("Hacker", "copilot:access"), false);
    assert.equal(permissionService.hasPermission(null, "copilot:access"), false);
    assert.equal(permissionService.hasPermission("Admin", "not-a-permission"), false);
});

test("assignable per role: revoking the Learner grant removes it from every inheriting role", () => {
    permissionService.setGrant("Learner", "copilot:access", false, "Admin");
    for (const role of ["Learner", "TA", "Instructor", "Admin"]) {
        assert.equal(permissionService.hasPermission(role, "copilot:access"), false, role);
    }
    permissionService.setGrant("TA", "copilot:access", true, "Admin");
    assert.equal(permissionService.hasPermission("Learner", "copilot:access"), false);
    assert.equal(permissionService.hasPermission("TA", "copilot:access"), true);
    assert.equal(permissionService.resolve("Admin", "copilot:access").from, "TA");
});

test("override on a child role affects only that role", () => {
    permissionService.setOverride("Learner", "copilot:access", "deny", "Admin");
    assert.deepEqual(permissionService.resolve("Learner", "copilot:access"), { allowed: false, source: "override" });
    assert.equal(permissionService.hasPermission("TA", "copilot:access"), true);
    assert.equal(permissionService.hasPermission("Admin", "copilot:access"), true);

    permissionService.setOverride("Moderator", "copilot:access", "allow", "Admin");
    assert.equal(permissionService.hasPermission("Moderator", "copilot:access"), true);

    permissionService.setOverride("Learner", "copilot:access", null, "Admin"); // clear
    assert.equal(permissionService.hasPermission("Learner", "copilot:access"), true);
});

test("invalid grant / override input is rejected", () => {
    assert.deepEqual(permissionService.setGrant("Nobody", "copilot:access", true, "Admin"), { error: "ROLE_NOT_FOUND" });
    assert.deepEqual(permissionService.setGrant("TA", "fly", true, "Admin"), { error: "UNKNOWN_PERMISSION" });
    assert.deepEqual(permissionService.setOverride("TA", "copilot:access", "maybe", "Admin"), { error: "INVALID_EFFECT" });
    assert.deepEqual(permissionService.setOverride("Nobody", "copilot:access", "deny", "Admin"), { error: "ROLE_NOT_FOUND" });
    assert.deepEqual(permissionService.setOverride("TA", "fly", "deny", "Admin"), { error: "UNKNOWN_PERMISSION" });
});

test("audit log captures grant and override changes", () => {
    const before = auditLog.getEntries().length;
    permissionService.setGrant("TA", "copilot:access", true, "Admin");
    permissionService.setOverride("Learner", "copilot:access", "deny", "Admin");
    const entries = auditLog.getEntries().slice(before);
    assert.equal(entries.length, 2);
    assert.ok(entries.every((e) => e.action === "PERMISSION_CHANGE" && e.actorRole === "Admin"));
    assert.equal(entries[0].targetUserName, "TA - copilot:access");
    assert.match(entries[1].targetUserName, /Learner - copilot:access \(override: deny\)/);
    assert.equal(entries[1].newRole, "Denied");
});

test("matrix exposes grants, overrides and effective permissions", () => {
    permissionService.setOverride("Learner", "copilot:access", "deny", "Admin");
    const matrix = permissionService.getMatrix();
    assert.ok(matrix.permissions.includes("copilot:access"));
    assert.ok(matrix.grants.Learner.includes("copilot:access"));
    assert.equal(matrix.overrides.Learner["copilot:access"], "deny");
    assert.ok(!matrix.effective.Learner.includes("copilot:access"));
    assert.ok(matrix.effective.Instructor.includes("copilot:access"));
    assert.deepEqual(matrix.inheritance, ["Admin", "Instructor", "TA", "Learner"]);
});

// ---------------------------------------------------------------- HTTP: matrix routes
test("role matrix API: GET shows copilot:access, PUT override + PATCH grant are audited", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api/roles", require("../../routes/roleMatrix"));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}/api/roles`;
    const admin = { Authorization: `Bearer ${jwt.sign({ id: 1, role: "Admin" }, process.env.ACCESS_TOKEN_SECRET)}`, "Content-Type": "application/json" };
    const learner = { Authorization: `Bearer ${jwt.sign({ id: 2, role: "Learner" }, process.env.ACCESS_TOKEN_SECRET)}`, "Content-Type": "application/json" };
    try {
        let res = await fetch(`${base}/matrix`, { headers: admin });
        let body = await res.json();
        assert.equal(res.status, 200);
        assert.ok(body.permissions.includes("copilot:access"));
        assert.ok(body.effective.Admin.includes("copilot:access"));

        res = await fetch(`${base}/Learner/overrides/copilot:access`, { method: "PUT", headers: admin, body: JSON.stringify({ effect: "deny" }) });
        body = await res.json();
        assert.equal(res.status, 200);
        assert.equal(body.effective, false);
        assert.equal(body.auditEntry.action, "PERMISSION_CHANGE");

        res = await fetch(`${base}/Learner/overrides/copilot:access`, { method: "PUT", headers: admin, body: JSON.stringify({}) });
        assert.equal(res.status, 400);
        res = await fetch(`${base}/Learner/permissions/not-real`, { method: "PATCH", headers: admin, body: JSON.stringify({ granted: true }) });
        assert.equal(res.status, 400);
        res = await fetch(`${base}/Ghost/overrides/copilot:access`, { method: "PUT", headers: admin, body: JSON.stringify({ effect: "deny" }) });
        assert.equal(res.status, 404);

        res = await fetch(`${base}/Learner/overrides/copilot:access`, { method: "PUT", headers: learner, body: JSON.stringify({ effect: "allow" }) });
        assert.equal(res.status, 403); // only Admin manages the matrix
    } finally {
        server.close();
    }
});

// ---------------------------------------------------------------- middleware
test("requirePermission: 401 without user, 403 + audit when denied, next() when allowed", () => {
    const mw = requirePermission("copilot:access");
    const res = () => ({ code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

    let r = res();
    mw({ originalUrl: "/x" }, r, () => assert.fail("next"));
    assert.equal(r.code, 401);

    const before = auditLog.getEntries().length;
    r = res();
    mw({ originalUrl: "/api/copilot/chat", lmsUser: { id: 9, role: "Moderator" } }, r, () => assert.fail("next"));
    assert.equal(r.code, 403);
    assert.equal(r.body.requiredPermission, "copilot:access");
    assert.equal(auditLog.getEntries().length, before + 1);

    let called = false;
    mw({ originalUrl: "/x", lmsUser: { id: 2, role: "Learner" } }, res(), () => { called = true; });
    assert.ok(called);
});

// ---------------------------------------------------------------- TC-018 docs
test("OpenAPI spec documents /api/copilot/chat, /generate and /hint with examples, RBAC and rate limits", () => {
    const swaggerJsdoc = require("swagger-jsdoc");
    const spec = swaggerJsdoc({
        definition: { openapi: "3.0.0", info: { title: "t", version: "1" } },
        apis: [path.join(__dirname, "..", "..", "routes", "copilotRoutes.js")],
    });
    for (const p of ["/api/copilot/chat", "/api/copilot/generate", "/api/copilot/hint"]) {
        const op = spec.paths[p]?.post;
        assert.ok(op, `${p} documented`);
        assert.deepEqual(op.tags, ["Copilot"]);
        assert.ok(op.security, `${p} declares bearer auth`);
        assert.ok(op.responses["403"] && op.responses["429"], `${p} documents 403 + 429`);
        const examples = JSON.stringify(op.requestBody) + JSON.stringify(op.responses["200"]);
        assert.match(examples, /example/, `${p} has examples`);
    }
    const tag = spec.tags.find((t) => t.name === "Copilot");
    assert.match(tag.description, /copilot:access/);
    assert.match(tag.description, /Rate limits/);
    assert.match(spec.paths["/api/copilot/chat"].post.description, /text\/event-stream/);
});
