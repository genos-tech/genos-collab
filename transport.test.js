// transport.js (MIP-621): which hops may be plaintext, and Postgres TLS.

import { test } from "node:test";
import assert from "node:assert/strict";
import { isLoopback, isPrivateHost, pgSslConfig } from "./transport.js";

test("loopback is localhost, 127/8, ::1 and a Unix socket", () => {
    for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "", "/var/run/pg"]) {
        assert.equal(isLoopback(host), true, host);
    }
    for (const host of ["pg", "10.0.0.1", "postgres.railway.internal", "::2"]) {
        assert.equal(isLoopback(host), false, host);
    }
});

test("private hosts are loopback, private IPs, *.railway.internal and single labels", () => {
    for (const host of [
        "api",
        "backend-django.railway.internal",
        "BACKEND-DJANGO.RAILWAY.INTERNAL.",
        "10.1.2.3",
        "172.20.0.4",
        "192.168.1.1",
        "fd12:3456::1",
        "::1",
    ]) {
        assert.equal(isPrivateHost(host), true, host);
    }
    for (const host of [
        "api.genosai.dev",
        "railway.internal.example.com",
        "8.8.8.8",
        "172.32.0.1",
        "2606:4700::1",
    ]) {
        assert.equal(isPrivateHost(host), false, host);
    }
});

test("Postgres TLS defaults to require", () => {
    for (const sslmode of [undefined, "", "require", " REQUIRE "]) {
        assert.deepEqual(
            pgSslConfig({ sslmode, host: "postgres.railway.internal" }),
            { rejectUnauthorized: false },
            String(sslmode)
        );
    }
});

test("verify-full checks the certificate and the host name", () => {
    const ssl = pgSslConfig({ sslmode: "verify-full", host: "db.example.com", rootCert: "PEM" });
    assert.equal(ssl.rejectUnauthorized, true);
    assert.equal(ssl.ca, "PEM");
    assert.equal(ssl.checkServerIdentity, undefined);
});

test("verify-ca checks the certificate but not the host name", () => {
    const ssl = pgSslConfig({ sslmode: "verify-ca", host: "db.example.com" });
    assert.equal(ssl.rejectUnauthorized, true);
    assert.equal(typeof ssl.checkServerIdentity, "function");
    assert.equal(ssl.checkServerIdentity("db.example.com", {}), undefined);
});

test("disable is allowed only to loopback or a compose service", () => {
    for (const host of ["pg", "localhost", "127.0.0.1", "::1"]) {
        assert.equal(pgSslConfig({ sslmode: "disable", host }), false, host);
    }
    for (const host of ["postgres.railway.internal", "10.0.0.5", "db.example.com"]) {
        assert.throws(
            () => pgSslConfig({ sslmode: "disable", host }),
            /Postgres must be reached over TLS/,
            host
        );
    }
});

test("modes that fall back to plaintext, and typos, are refused", () => {
    for (const sslmode of ["prefer", "allow", "true", "requre"]) {
        assert.throws(
            () => pgSslConfig({ sslmode, host: "postgres.railway.internal" }),
            /is not one of/,
            sslmode
        );
    }
});
