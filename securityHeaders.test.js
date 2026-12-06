// MIP-2691: every plain HTTP answer carries `X-Content-Type-Options: nosniff`, whoever answers it.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Hocuspocus } from "@hocuspocus/server";
import { nosniffExtension } from "./securityHeaders.js";

let server;
let baseUrl;

before(async () => {
    server = new Hocuspocus({
        port: 0,
        quiet: true,
        // The same shape as server.js: a JSON answer for one path, Hocuspocus's default for the rest.
        async onRequest({ request, response }) {
            if ((request.url || "").split("?")[0] === "/json") {
                response.writeHead(403, { "Content-Type": "application/json" });
                response.end("{}");
                throw null;
            }
        },
        extensions: [nosniffExtension],
    });
    await server.listen();
    baseUrl = `http://127.0.0.1:${server.address.port}`;
});

after(async () => {
    await server.destroy();
});

test("the default answer carries it", async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
});

test("a handler's own JSON answer carries it, and keeps its other headers", async () => {
    const res = await fetch(`${baseUrl}/json`);
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("content-type"), "application/json");
});

test("server.js registers the extension", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./server.js", import.meta.url), "utf8");
    assert.match(src, /extensions: \[\s*nosniffExtension,/);
});
