# J-01: backend startup fix

Owner: Jnanadeep · Status: done · Code: `backend/server.js`, `backend/config/bootState.js`, `backend/scripts/measure-startup.js`

## Result

| Acceptance criterion | Measured (2 Dec 2026) | Pass |
|---|---|---|
| Port 5000 opens immediately | 0.19 s | Yes |
| `curl localhost:5000/api/health` returns JSON within 3 s of start | 0.90 s (`"status":"starting"`), then `"healthy"` once loaded | Yes |
| "Backend running on port 5000" prints before service init | Log line 2; Socket.IO, the LMS sockets and the notification worker start afterwards (lines 19 to 22) | Yes |
| Health stays responsive while the app loads | Slowest reply 1.35 s | Yes |

Re-check it at any time with `npm run verify:startup` from `backend/`. It runs 7 checks and exits non-zero if any fail.

## Root cause

`server.js` used to do all of this **before** `httpServer.listen(5000)`:

1. require `app.js`, which synchronously loads every route, service and SDK (Prisma, SendGrid, Twilio, AWS, swagger-jsdoc and others);
2. build the Swagger spec by parsing every route file;
3. initialise Socket.IO, the LMS socket namespace, `src/live/liveSocket` and the `notificationQueueService` worker.

All of that runs on Node's single thread, so the port stayed closed until everything finished. On this machine that took 5.8 to 18.6 s, and longer when OneDrive had files offloaded. Health checks and the mobile app timed out in the meantime.

Two other causes were found and already fixed earlier:

- **OneDrive Files On-Demand:** backend dependencies resolving to cloud-only files stalled the `require` calls. They are now installed locally in `backend/node_modules`.
- **Mobile loopback and firewall:** the phone could not reach `localhost`, so it now uses the LAN IP and a firewall rule.

## Fix

- **Listen first.** `server.js` creates the HTTP server and calls `listen()` before loading anything else. While loading, a small built-in handler answers `GET /api/health` with `200 {"status":"starting", ...}` and every other route with `503 SERVER_STARTING` plus `Retry-After: 2`.
- **Load progressively.** It then requires the modules `app.js` needs one per event-loop tick, so health checks are still answered between them. The list is parsed from `app.js`, so it cannot drift. After that it swaps in the Express app.
- **Background services after listen.** Socket.IO, the LMS namespace, live sessions and the notification worker initialise only after the app is ready. A failure is logged and reported in health; it does not crash the server.
- **Lazy Swagger.** The spec is built on the first `/api-docs` request instead of at boot.
- **Per-service health.** `config/bootState.js` tracks `http`, `app`, `sockets` and `notificationWorker`. `/api/health` reports each one and turns `"healthy"` once all are ready.

## Startup log (2 Dec 2026, port 5000)

```
Thinkz LMS Backend running on port 5000
...
[boot +2967ms] app ready: all /api routes are now served
[boot +2970ms] attaching Socket.IO
[boot +3351ms] LMS socket namespace ready
[boot +3372ms] live-session sockets ready
[boot +3372ms] initializing src/live/liveSocket
```
