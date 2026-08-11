// Tests for the structured logger. Uses Node's built-in test runner
// (node --test) so genos-collab gains no dependency. Run: `npm test`.
//
// The logger is import-time-configured from LOG_FORMAT, so each mode is
// exercised in its own child process with the env set — that also captures
// the real stdout/stderr split, which is the crux of the Railway fix.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Runs a snippet that imports the real logger.js, returns {stdout, stderr}.
function runWithLogger(snippet, env) {
    const code = `import { logger } from ${JSON.stringify(path.join(__dirname, "logger.js"))};\n${snippet}`;
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", code], {
        env: { ...process.env, ...env },
        encoding: "utf8",
    });
    return stdout;
}

test("json mode: error emits single-line JSON with level=error on stdout", () => {
    const out = runWithLogger(`logger.error("boom");`, { LOG_FORMAT: "json" }).trim();
    assert.equal(out.split("\n").length, 1, "must be one physical line");
    const obj = JSON.parse(out);
    assert.equal(obj.level, "error");
    assert.equal(obj.message, "boom");
    assert.equal(obj.logger, "collab");
    assert.ok(obj.timestamp.endsWith("Z"));
});

test("json mode: warn is warn (not force-stamped error via stderr)", () => {
    const out = runWithLogger(`logger.warn("denied");`, { LOG_FORMAT: "json" }).trim();
    const obj = JSON.parse(out);
    assert.equal(obj.level, "warn");
});

test("json mode: all levels go to stdout, not stderr", () => {
    // If any level leaked to stderr, execFileSync would still succeed but the
    // captured stdout would be missing that line. Assert all three land here.
    const out = runWithLogger(
        `logger.info("i"); logger.warn("w"); logger.error("e");`,
        { LOG_FORMAT: "json" },
    ).trim();
    const levels = out.split("\n").map((l) => JSON.parse(l).level);
    assert.deepEqual(levels, ["info", "warn", "error"]);
});

test("json mode: Error argument keeps its stack, folded single-line", () => {
    const out = runWithLogger(
        `logger.error("failed:", new Error("kaboom"));`,
        { LOG_FORMAT: "json" },
    ).trim();
    assert.equal(out.split("\n").length, 1, "stack newlines must be JSON-escaped");
    const obj = JSON.parse(out);
    assert.match(obj.message, /failed:/);
    assert.match(obj.message, /kaboom/);
});

test("json mode: Railway context fields included when env present", () => {
    const out = runWithLogger(`logger.info("hi");`, {
        LOG_FORMAT: "json",
        RAILWAY_SERVICE_NAME: "backend-collab",
        RAILWAY_DEPLOYMENT_ID: "dep_9",
    }).trim();
    const obj = JSON.parse(out);
    assert.equal(obj.service, "backend-collab");
    assert.equal(obj.deployment, "dep_9");
});

test("text mode: readable [collab]-prefixed line, not JSON", () => {
    const out = runWithLogger(`logger.info("table ready");`, { LOG_FORMAT: "text" }).trim();
    assert.match(out, /^\[collab\] table ready$/);
});

test("text mode is the default when LOG_FORMAT is unset", () => {
    const out = runWithLogger(`logger.info("hello");`, { LOG_FORMAT: "" }).trim();
    assert.match(out, /^\[collab\] hello$/);
});
