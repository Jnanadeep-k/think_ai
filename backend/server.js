/*
 * Backend entry point (TC-001: non-blocking startup).
 *
 * The HTTP port opens FIRST, before the application or any background service
 * loads. Until the app is ready a tiny built-in handler answers:
 *   - GET /api/health (and /health): 200 JSON with status "starting"
 *   - everything else:               503 JSON { code: "SERVER_STARTING" }
 *
 * The app is then loaded progressively, yielding to the event loop between
 * modules so health checks keep being answered. Socket.IO, the LMS socket
 * namespace and the notification worker initialize only AFTER listen().
 */
require("dotenv").config({ quiet: true });

const http = require("http");
const fs = require("fs");
const path = require("path");
const bootState = require("./config/bootState");

const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || "0.0.0.0";

const since = () => `${Date.now() - bootState.startedAt}ms`;
const step = (message) => console.log(`[boot +${since()}] ${message}`);
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// ------------------------------------------------------------
// Boot handler: serves health checks while the app is loading.
// ------------------------------------------------------------
function sendJson(res, status, body, extraHeaders = {}) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
    res.end(JSON.stringify(body));
}

function bootHandler(req, res) {
    const url = (req.url || "/").split("?")[0];
    if (req.method === "GET" && (url === "/api/health" || url === "/health")) {
        const body = bootState.health();
        return sendJson(res, body.status === "error" ? 503 : 200, body);
    }
    return sendJson(
        res,
        503,
        { success: false, code: "SERVER_STARTING", message: "Server is starting, please retry shortly." },
        { "Retry-After": "2" }
    );
}

let requestHandler = bootHandler;
const httpServer = http.createServer((req, res) => requestHandler(req, res));

// ------------------------------------------------------------
// Progressive warm-up list: heavy packages first, then every route
// module. Requiring them one per event-loop tick keeps each blocking
// slice short; require('./app') then finds them already cached.
// ------------------------------------------------------------
function warmupModules() {
    const packages = [
        "express", "cors", "morgan", "swagger-ui-express", "zod", "jsonwebtoken",
        "bcryptjs", "express-rate-limit", "@sendgrid/mail", "pg", "@prisma/client",
        "./config/database", "./config/db",
    ];
    const routeDirs = ["routes", "src/routes"];
    const routes = routeDirs.flatMap((dir) => {
        try {
            return fs.readdirSync(path.join(__dirname, dir))
                .filter((f) => f.endsWith(".js"))
                .map((f) => `./${dir}/${f}`);
        } catch {
            return [];
        }
    });
    return [...packages, ...routes, "./lms"];
}

async function loadApplication() {
    bootState.set("app", "loading");
    const modules = warmupModules();
    step(`warming ${modules.length} modules`);
    for (const id of modules) {
        try {
            require(id);
        } catch {
            // A broken module is reported by require('./app') below with its
            // real stack; warm-up itself must never abort startup.
        }
        await yieldToEventLoop();
    }

    step("loading app.js");
    const app = require("./app");
    requestHandler = app;
    bootState.set("app", "ready");
    step("app ready: all /api routes are now served");
    await yieldToEventLoop();
    return app;
}

function initSockets(app) {
    step("attaching Socket.IO");
    const { Server } = require("socket.io");
    const io = new Server(httpServer, {
        cors: { origin: "*", methods: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
    });
    app.set("io", io);

    require("./lms").startLmsWorker(app, io);
    step("LMS socket namespace ready");

    require("./sockets/index")(io);
    step("live-session sockets ready");

    step("initializing src/live/liveSocket");
    require("./src/live/liveSocket")(io);
    step("src/live/liveSocket ready");

    bootState.set("sockets", "ready");
}

function startBackgroundWorkers() {
    step("starting notification queue worker");
    require("./services/notificationQueueService").startWorker();
    bootState.set("notificationWorker", "ready");
    step("notification queue worker started");
}

async function bootstrap() {
    let app;
    try {
        app = await loadApplication();
    } catch (error) {
        bootState.fail("app", error);
        console.error("[boot] Application failed to load:", error);
        return; // keep serving /api/health so the failure is visible
    }

    try {
        initSockets(app);
    } catch (error) {
        bootState.fail("sockets", error);
        console.error("[boot] Socket initialization failed:", error);
    }

    try {
        startBackgroundWorkers();
    } catch (error) {
        bootState.fail("notificationWorker", error);
        console.error("[boot] Notification worker failed to start:", error);
    }

    step("startup complete");
}

// ------------------------------------------------------------
// Listen immediately, then initialize everything else.
// ------------------------------------------------------------
httpServer.on("error", (error) => {
    console.error(`[boot] HTTP server error on port ${PORT}:`, error.message);
    process.exit(1);
});

httpServer.listen(PORT, HOST, () => {
    bootState.set("http", "up");
    console.log("==============================================");
    console.log(`Thinkz LMS Backend running on port ${PORT}`);
    console.log(`Health:  http://localhost:${PORT}/api/health`);
    console.log(`Swagger: http://localhost:${PORT}/api-docs`);
    console.log("==============================================");
    step("listening; loading application in the background");
    bootstrap();
});

module.exports = httpServer;
