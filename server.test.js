// Boot checks in server.js (MIP-719). Each case starts the real entry point
// in a child process with a chosen env and checks that it refuses to start
// before it opens a database connection or a port.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function boot(env) {
    // Only what we pass: an ambient PG_PASSWORD or JWT_SECRET on a developer
    // machine must not make the refusal cases pass for the wrong reason.
    return spawnSync(process.execPath, [path.join(__dirname, "server.js")], {
        env: { PATH: process.env.PATH, PG_HOST: "127.0.0.1", PG_PORT: "1", ...env },
        encoding: "utf8",
        timeout: 10_000,
    });
}

test("refuses to start without PG_PASSWORD (no 'postgres' fallback)", () => {
    const r = boot({ JWT_SECRET: "x" });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /PG_PASSWORD is unset/);
});

test("refuses to start without JWT_SECRET", () => {
    const r = boot({ PG_PASSWORD: "x" });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /JWT_SECRET is unset/);
});

// A typo here must not become a re-check every millisecond (MIP-714):
// parseInt("1m") is 1, and setInterval(fn, NaN) runs every millisecond too.
test("refuses to start with an ACCESS_RECHECK_MS that isn't a positive number", () => {
    for (const value of ["1m", "60s", "abc", "0", "-5", "1.5"]) {
        const r = boot({ JWT_SECRET: "x", PG_PASSWORD: "x", ACCESS_RECHECK_MS: value });
        assert.equal(r.status, 1, value);
        assert.match(r.stdout + r.stderr, /ACCESS_RECHECK_MS must be a positive number/, value);
    }
});
