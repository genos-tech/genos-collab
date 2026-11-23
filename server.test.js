// Boot checks in server.js (MIP-719). Each case starts the real entry point
// in a child process with a chosen env and checks that it refuses to start
// before it opens a database connection or a port.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import path from "node:path";
import jwt from "jsonwebtoken";
import { INTERNAL_AUDIENCE, REPLACE_BLOCKS_PATH } from "./bodyReplace.js";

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

test("refuses to start with no way to verify a token", () => {
    const r = boot({ PG_PASSWORD: "x" });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /no way to verify client tokens/);
});

// MIP-2243: a secret alone is not enough once the HS256 window is closed.
test("refuses to start with JWT_ACCEPT_HS256=false and no JWT_PUBLIC_KEY", () => {
    const r = boot({ PG_PASSWORD: "x", JWT_SECRET: "x", JWT_ACCEPT_HS256: "false" });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /no way to verify client tokens/);
});

// MIP-621: the api's body push has its own secret, never the user-token key.
test("refuses to start with COLLAB_INTERNAL_SECRET equal to JWT_SECRET", () => {
    const r = boot({ JWT_SECRET: "same", PG_PASSWORD: "x", COLLAB_INTERNAL_SECRET: "same" });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /COLLAB_INTERNAL_SECRET equals JWT_SECRET/);
});

// MIP-621: plaintext Postgres only to loopback or a compose service, and no
// mode that falls back to plaintext.
test("refuses to start on a Postgres sslmode that can be plaintext", () => {
    for (const [mode, host, message] of [
        ["disable", "postgres.railway.internal", /Postgres must be reached over TLS/],
        ["prefer", "postgres.railway.internal", /PG_SSLMODE=prefer is not one of/],
        ["allow", "127.0.0.1", /PG_SSLMODE=allow is not one of/],
    ]) {
        const r = boot({ JWT_SECRET: "x", PG_PASSWORD: "x", PG_SSLMODE: mode, PG_HOST: host });
        assert.equal(r.status, 1, mode);
        assert.match(r.stdout + r.stderr, message, mode);
    }
});

// MIP-621: the access check forwards each user's JWT to DJANGO_BASE_URL.
test("refuses to start on a plaintext DJANGO_BASE_URL off the private network", () => {
    for (const url of ["http://api.genosai.dev/api/v2", "not a url", "ftp://api/api/v2"]) {
        const r = boot({ JWT_SECRET: "x", PG_PASSWORD: "x", DJANGO_BASE_URL: url });
        assert.equal(r.status, 1, url);
        assert.match(r.stdout + r.stderr, /DJANGO_BASE_URL (is plaintext|must be an http)/, url);
    }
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

// The pool's TLS wiring, without a database (MIP-621). A fake Postgres
// records the first packet server.js sends: with TLS on, node-postgres opens
// with an SSLRequest (length 8, code 80877103); with it off, a StartupMessage
// (protocol 3.0). The fake then hangs up, so the boot fails and exits.
async function firstPgPacket(env) {
    const seen = [];
    const fake = net.createServer((socket) => {
        socket.once("data", (chunk) => {
            seen.push(chunk.subarray(0, 8));
            socket.destroy();
        });
    });
    fake.listen(0, "127.0.0.1");
    await once(fake, "listening");
    try {
        const child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
            env: {
                PATH: process.env.PATH,
                JWT_SECRET: "x",
                PG_PASSWORD: "x",
                PG_HOST: "127.0.0.1",
                PG_PORT: String(fake.address().port),
                PORT: "0",
                ...env,
            },
            stdio: "ignore",
        });
        const timer = setTimeout(() => child.kill(), 10_000);
        await once(child, "exit");
        clearTimeout(timer);
    } finally {
        fake.close();
    }
    assert.equal(seen.length, 1, "server.js never reached Postgres");
    return seen[0];
}

const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

test("asks Postgres for TLS by default", async () => {
    assert.deepEqual(await firstPgPacket({}), SSL_REQUEST);
});

test("PG_SSLMODE=disable to loopback starts in plaintext", async () => {
    const packet = await firstPgPacket({ PG_SSLMODE: "disable" });
    assert.notDeepEqual(packet, SSL_REQUEST);
    assert.equal(packet.readUInt32BE(4), 196608, "a protocol 3.0 StartupMessage");
});

// Which secret the running server checks the api's body push against
// (MIP-621). server.js only listens once ensureTable() has run, so this fake
// Postgres answers just that: AuthenticationOk + ReadyForQuery to the
// startup packet, then CommandComplete + ReadyForQuery to each query.
const pgMessage = (type, body) => {
    const head = Buffer.alloc(5);
    head.write(type, 0);
    head.writeUInt32BE(4 + body.length, 1);
    return Buffer.concat([head, body]);
};
const READY = pgMessage("Z", Buffer.from("I"));

function fakePostgres() {
    return net.createServer((socket) => {
        let buf = Buffer.alloc(0);
        let started = false;
        socket.on("error", () => {});
        socket.on("data", (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            for (;;) {
                // The startup packet has no type byte; every later one does.
                const offset = started ? 1 : 0;
                if (buf.length < offset + 4) return;
                const end = offset + buf.readUInt32BE(offset);
                if (buf.length < end) return;
                const type = started ? String.fromCharCode(buf[0]) : null;
                buf = buf.subarray(end);
                if (!started) {
                    started = true;
                    socket.write(Buffer.concat([pgMessage("R", Buffer.alloc(4)), READY]));
                } else if (type === "Q") {
                    socket.write(Buffer.concat([pgMessage("C", Buffer.from("CREATE TABLE\0")), READY]));
                }
            }
        });
    });
}

async function freePort() {
    const probe = net.createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address();
    probe.close();
    await once(probe, "close");
    return port;
}

// Boot server.js against the fake Postgres, then POST a push signed with
// `signingKey`. documentName is invalid on purpose, so a token that passes
// is answered 400 before any document is touched, and one that doesn't, 401.
async function pushStatus(env, signingKey) {
    const pg = fakePostgres().listen(0, "127.0.0.1");
    await once(pg, "listening");
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
        env: {
            PATH: process.env.PATH,
            JWT_SECRET: "user-token-key",
            PG_PASSWORD: "x",
            PG_HOST: "127.0.0.1",
            PG_PORT: String(pg.address().port),
            PG_SSLMODE: "disable",
            PORT: String(port),
            ...env,
        },
        stdio: "ignore",
    });
    try {
        const base = `http://127.0.0.1:${port}`;
        const deadline = Date.now() + 10_000;
        for (;;) {
            const up = await fetch(`${base}/`).then((r) => r.ok, () => false);
            if (up) break;
            assert.ok(child.exitCode === null, "server.js exited before listening");
            assert.ok(Date.now() < deadline, "server.js never started listening");
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const token = jwt.sign({ aud: INTERNAL_AUDIENCE }, signingKey, { expiresIn: 60 });
        const response = await fetch(`${base}${REPLACE_BLOCKS_PATH}`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ documentName: "not-a-document", blocks: [] }),
        });
        return response.status;
    } finally {
        child.kill();
        if (child.exitCode === null) await once(child, "exit");
        pg.close();
    }
}

test("the body push is checked against COLLAB_INTERNAL_SECRET, not JWT_SECRET", async () => {
    const env = { COLLAB_INTERNAL_SECRET: "push-key" };
    assert.equal(await pushStatus(env, "push-key"), 400, "signed with the push secret");
    assert.equal(await pushStatus(env, "user-token-key"), 401, "signed with the user-token key");
});

test("the body push answers 503 with no COLLAB_INTERNAL_SECRET", async () => {
    assert.equal(await pushStatus({}, "user-token-key"), 503);
});
