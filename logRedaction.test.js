// Log redaction (MIP-622): secrets and emails never reach a log line.
//
// logRedaction.js is a port of genos-api's; this checks it against this
// repo's copy of the shared cases, and that logger.js redacts in both modes,
// an Error's stack included. Run: `npm test`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { redact } from "./logRedaction.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CASES = JSON.parse(readFileSync(path.join(__dirname, "log_redaction_cases.json"), "utf8"));

// Made up, like everything in the cases file.
const EMAIL = "someone@example.com";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjo0Mn0.c2lnbmF0dXJl";

for (const { in: input, out } of CASES.masked) {
    test(`masks: ${input}`, () => {
        assert.equal(redact(input), out);
    });
}

for (const text of CASES.unchanged) {
    test(`leaves alone: ${text}`, () => {
        assert.equal(redact(text), text);
    });
}

// Both streams, since text mode sends errors to stderr.
function runWithLogger(snippet, env) {
    const code = `import { logger } from ${JSON.stringify(path.join(__dirname, "logger.js"))};\n${snippet}`;
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", code], {
        env: { ...process.env, ...env },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
    return stdout;
}

const FAILING = `logger.error("lookup failed:", new Error("no account for ${EMAIL} with token ${JWT}"));`;

test("json mode: message and stack are redacted", () => {
    const obj = JSON.parse(runWithLogger(FAILING, { LOG_FORMAT: "json" }).trim());
    assert.match(obj.message, /at /, "the stack is still there");
    assert.ok(!obj.message.includes(EMAIL));
    assert.ok(!obj.message.includes(JWT));
    assert.match(obj.message, /\[EMAIL\]/);
});

test("json mode: redacted before encoding", () => {
    // Encoded, `"password": "a b"` becomes `\"password\": \"a b\"`, which
    // the quoted-value pattern can't see.
    const out = runWithLogger(`logger.info('payload {"password": "hunter2 with spaces"}');`, {
        LOG_FORMAT: "json",
    });
    assert.equal(JSON.parse(out.trim()).message, 'payload {"password": "[REDACTED]"}');
});

test("text mode: message and stack are redacted", () => {
    // Text mode writes errors to stderr; run it through info to read stdout.
    const out = runWithLogger(FAILING.replace("logger.error", "logger.info"), { LOG_FORMAT: "text" });
    assert.match(out, /^\[collab\] lookup failed:/);
    assert.ok(!out.includes(EMAIL));
    assert.ok(!out.includes(JWT));
});

test("a long run with nothing to mask stays linear", () => {
    // A base64 blob in a logged payload. Before the email pattern was
    // anchored, 160k characters took 50 s in Python.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let seed = 1;
    const blob = Array.from({ length: 200_000 }, () => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return alphabet[seed % alphabet.length];
    }).join("");
    for (const text of [blob, "a.".repeat(100_000), `x@${"a.".repeat(100_000)}`]) {
        const started = performance.now();
        redact(text);
        assert.ok(performance.now() - started < 2000, `${text.slice(0, 10)}… took too long`);
    }
});
