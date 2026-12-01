/*
 * TC-014 gate: runs the copilot integration tests with Node's built-in
 * coverage and fails unless every test passes AND each copilot source file
 * has at least MIN_LINE_COVERAGE % line coverage.
 *
 *   npm run test:copilot
 *
 * Works on Node 20 and 22 (no shell globs; parses both coverage layouts).
 */
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const MIN_LINE_COVERAGE = Number(process.env.COPILOT_MIN_COVERAGE) || 85;
const root = path.join(__dirname, "..");
const testDir = path.join(root, "test", "copilot");

// Source files that make up the copilot feature (TC-003, TC-004, TC-013).
const TARGETS = [
    "config/secrets.js",
    "middleware/requirePermission.js",
    "routes/copilotRoutes.js",
    "services/permissionService.js",
    "services/copilot/contextService.js",
    "services/copilot/copilotService.js",
    "services/copilot/llmClient.js",
    "services/copilot/rateLimiter.js",
    "services/copilot/sessionStore.js",
    "sockets/copilotSocket.js",
];

const files = fs.readdirSync(testDir).filter((f) => f.endsWith(".test.js")).map((f) => path.join("test", "copilot", f));
const run = spawnSync(process.execPath, ["--test", "--experimental-test-coverage", "--test-concurrency=1", ...files], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
});
const output = `${run.stdout || ""}\n${run.stderr || ""}`;

const count = (name) => Number((output.match(new RegExp(`^# ${name} (\\d+)`, "m")) || [])[1] || 0);
const tests = count("tests");
const failed = count("fail");

let ok = run.status === 0 && failed === 0 && tests > 0;
console.log(`copilot tests: ${tests} run, ${tests - failed} passed, ${failed} failed`);

console.log(`\nline coverage (minimum ${MIN_LINE_COVERAGE}%):`);
const results = TARGETS.map((target) => {
    const base = path.basename(target).replace(/\./g, "\\.");
    // Matches "# services/copilot/llmClient.js | 100.00 | ..." (Node 20)
    // and the indented tree row "#   llmClient.js | 100.00 | ..." (Node 22).
    const row = output.match(new RegExp(`^#\\s+(?:[\\w./\\\\-]*[/\\\\])?${base}\\s*\\|\\s*([\\d.]+)\\s*\\|\\s*([\\d.]+)`, "m"));
    const line = row ? Number(row[1]) : null;
    const branch = row ? Number(row[2]) : null;
    const pass = line !== null && line >= MIN_LINE_COVERAGE;
    if (!pass) ok = false;
    console.log(`  ${pass ? "PASS" : "FAIL"}  ${target.padEnd(38)} lines ${line === null ? "n/a" : line.toFixed(2).padStart(6)}%  branches ${branch === null ? "n/a" : branch.toFixed(2).padStart(6)}%`);
    return line;
});

const measured = results.filter((v) => v !== null);
if (measured.length) {
    const avg = measured.reduce((a, b) => a + b, 0) / measured.length;
    console.log(`\n  average line coverage: ${avg.toFixed(2)}%`);
}

if (!ok) {
    if (failed > 0 || run.status !== 0) {
        console.log("\n--- failing test output ---");
        console.log(output.split("\n").filter((l) => /^not ok|error:|expected|actual/.test(l)).slice(0, 40).join("\n"));
    }
    console.log("\nTC-014: FAILED");
    process.exit(1);
}
console.log("\nTC-014: PASSED");
