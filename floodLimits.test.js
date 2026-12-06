// Flood limits (MIP-2233): unit tests for the pieces, and a real Hocuspocus
// server + provider for the message-size, document-size and connection limits.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { Hocuspocus } from "@hocuspocus/server";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import {
    clientIp,
    createConnectThrottle,
    describeMessage,
    limitsFromEnv,
    withFloodLimits,
    DEFAULTS,
} from "./floodLimits.js";

const quiet = { warnings: [], warn(m) { this.warnings.push(m); }, info() {}, error() {} };

// --- units ----------------------------------------------------------------

test("limits default, read from the environment, and fall back on junk", () => {
    assert.deepEqual(limitsFromEnv({}), DEFAULTS);
    const log = { warnings: [], warn(m) { this.warnings.push(m); } };
    const l = limitsFromEnv(
        { COLLAB_MAX_UPDATE_BYTES: "1000", COLLAB_MAX_DOCUMENT_BYTES: "abc", COLLAB_CONNECTS_PER_MINUTE: "0" },
        log,
    );
    assert.equal(l.maxUpdateBytes, 1000);
    assert.equal(l.maxDocumentBytes, DEFAULTS.maxDocumentBytes);
    assert.equal(l.connectsPerMinute, 0);
    assert.equal(log.warnings.length, 1);
});

test("the client address is the proxy-appended entry, not the spoofable front", () => {
    const request = { headers: { "x-forwarded-for": "6.6.6.6, 9.9.9.9" }, socket: { remoteAddress: "10.0.0.1" } };
    assert.equal(clientIp(request, 1), "9.9.9.9");
    assert.equal(clientIp(request, 0), "10.0.0.1");
    assert.equal(clientIp({ headers: {}, socket: { remoteAddress: "10.0.0.1" } }, 1), "10.0.0.1");
});

test("connect throttle: bans past the limit, per address, and lifts the ban", () => {
    let t = 1_000_000;
    const refuse = createConnectThrottle({ perMinute: 3, banSeconds: 60, now: () => t });
    assert.deepEqual([1, 2, 3, 4].map(() => refuse("a")), [false, false, false, true]);
    assert.equal(refuse("b"), false, "another address is unaffected");
    t += 30_000;
    assert.equal(refuse("a"), true, "still banned");
    t += 31_000;
    assert.equal(refuse("a"), false, "ban over");
});

test("connect throttle: 0 turns it off", () => {
    const refuse = createConnectThrottle({ perMinute: 0, banSeconds: 60 });
    for (let i = 0; i < 500; i++) assert.equal(refuse("a"), false);
});

// --- real server ------------------------------------------------------------

let server;
let url;
const stored = new Map();
const limits = {
    maxUpdateBytes: 2_000,
    maxDocumentBytes: 6_000,
    connectsPerMinute: 1000,
    banSeconds: 60,
    trustedProxyHops: 1,
};

before(async () => {
    server = new Hocuspocus({
        port: 0,
        quiet: true,
        debounce: 0,
        timeout: 2000,
        ...withFloodLimits({}, { limits, logger: quiet }),
    });
    await server.listen();
    url = `ws://127.0.0.1:${server.address.port}`;
});

after(async () => {
    await server.destroy();
});

const open = [];
function tab(name, doc = new Y.Doc()) {
    const socket = new HocuspocusProviderWebsocket({ url, WebSocketPolyfill: WebSocket });
    const closes = [];
    const provider = new HocuspocusProvider({
        websocketProvider: socket,
        name,
        document: doc,
        onClose: ({ event }) => closes.push(event.code),
    });
    open.push(() => {
        provider.destroy();
        socket.destroy();
    });
    return { doc, provider, closes };
}
const until = async (what, predicate, ms = 4000) => {
    const deadline = Date.now() + ms;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 10));
    }
};
after(() => open.forEach((close) => close()));

test("describeMessage tells a write from a read", async () => {
    const seen = [];
    const probe = new Hocuspocus({
        port: 0,
        quiet: true,
        timeout: 2000,
        async beforeHandleMessage({ update }) {
            seen.push(describeMessage(update));
        },
    });
    await probe.listen();
    const socket = new HocuspocusProviderWebsocket({
        url: `ws://127.0.0.1:${probe.address.port}`,
        WebSocketPolyfill: WebSocket,
    });
    const provider = new HocuspocusProvider({ websocketProvider: socket, name: "probe", document: new Y.Doc() });
    await until("sync", () => provider.isSynced);
    provider.document.getText("t").insert(0, "hi");
    await until("an update message", () => seen.some((m) => m.writes));
    assert.ok(seen.some((m) => m.type === 0 && !m.writes), "sync step 1 is a read");
    provider.destroy();
    socket.destroy();
    await probe.destroy();
});

test("a normal edit passes", async () => {
    const a = tab("note:ok");
    await until("sync", () => a.provider.isSynced);
    a.doc.getText("t").insert(0, "hello");
    const b = tab("note:ok");
    await until("b sees it", () => b.doc.getText("t").toString() === "hello");
});

test("one message over the size limit closes the connection and is not applied", async () => {
    const a = tab("note:bigmsg");
    await until("sync", () => a.provider.isSynced);
    quiet.warnings.length = 0;
    a.doc.getText("t").insert(0, "x".repeat(limits.maxUpdateBytes + 500));
    await until("a refusal", () => quiet.warnings.some((w) => /message refused/.test(w)));
    assert.match(quiet.warnings.join("\n"), /over the 2000-byte limit/);
    const b = tab("note:bigmsg");
    await until("b sync", () => b.provider.isSynced);
    assert.equal(b.doc.getText("t").toString(), "", "the oversized write never reached the document");
});

test("a document at its size cap refuses further writes but still serves reads", async () => {
    const a = tab("note:full");
    await until("sync", () => a.provider.isSynced);
    // A second tab keeps the document loaded (there is no database in this test) once `a` is closed.
    const keeper = tab("note:full");
    await until("keeper sync", () => keeper.provider.isSynced);
    // several updates under the per-message limit, together over the document limit
    for (let i = 0; i < 5; i++) {
        a.doc.getText("t").insert(0, `${i}`.repeat(1500));
        await new Promise((r) => setTimeout(r, 60));
    }
    await until("a document refusal", () => quiet.warnings.some((w) => /write refused: document is/.test(w)));
    const reader = tab("note:full");
    await until("reader sync", () => reader.provider.isSynced);
    assert.ok(reader.doc.getText("t").toString().length >= limits.maxDocumentBytes - 3000, "reads still work");
});

test("connection attempts past the per-address limit are refused with a logged reason", async () => {
    const strict = new Hocuspocus({
        port: 0,
        quiet: true,
        timeout: 2000,
        ...withFloodLimits({}, { limits: { ...limits, connectsPerMinute: 2 }, logger: quiet }),
    });
    await strict.listen();
    quiet.warnings.length = 0;
    const tabs = [];
    for (let i = 0; i < 4; i++) {
        const socket = new HocuspocusProviderWebsocket({
            url: `ws://127.0.0.1:${strict.address.port}`,
            WebSocketPolyfill: WebSocket,
        });
        const provider = new HocuspocusProvider({ websocketProvider: socket, name: `doc:${i}`, document: new Y.Doc() });
        tabs.push({ socket, provider });
        await until(`attempt ${i}`, () => provider.isSynced || quiet.warnings.length > 0 || i < 2, 1500).catch(() => {});
    }
    await until("a throttle refusal", () => quiet.warnings.some((w) => /too many attempts/.test(w)));
    assert.ok(tabs[0].provider.isSynced, "the first attempts were served");
    for (const { provider, socket } of tabs) {
        provider.destroy();
        socket.destroy();
    }
    await strict.destroy();
});

// --- default document cap (5 MiB) -------------------------------------------

test("the default document cap is 5 MiB and the environment still overrides it", () => {
    assert.equal(DEFAULTS.maxDocumentBytes, 5 * 1024 * 1024);
    assert.equal(limitsFromEnv({}).maxDocumentBytes, 5 * 1024 * 1024);
    assert.equal(limitsFromEnv({ COLLAB_MAX_DOCUMENT_BYTES: "26214400" }).maxDocumentBytes, 26214400);
    assert.equal(limitsFromEnv({ COLLAB_MAX_DOCUMENT_BYTES: "0" }).maxDocumentBytes, 0);
});

test("with the default cap, a document just under 5 MiB takes writes and one just over refuses them", async () => {
    const warnings = [];
    const log = { warn: (m) => warnings.push(m), info() {}, error() {} };
    const big = new Hocuspocus({
        port: 0,
        quiet: true,
        debounce: 0,
        timeout: 20000,
        ...withFloodLimits({}, { limits: { ...DEFAULTS, connectsPerMinute: 1000 }, logger: log }),
    });
    await big.listen();
    const socket = new HocuspocusProviderWebsocket({
        url: `ws://127.0.0.1:${big.address.port}`,
        WebSocketPolyfill: WebSocket,
    });
    const provider = new HocuspocusProvider({ websocketProvider: socket, name: "note:cap5", document: new Y.Doc() });
    await until("sync", () => provider.isSynced, 10000);
    const MiB = 1024 * 1024;
    const text = provider.document.getText("t");
    // two chunks, each under the 5 MiB message limit: about 4.6 MiB in total, under the cap
    text.insert(0, "a".repeat(2.3 * MiB));
    await new Promise((r) => setTimeout(r, 300));
    text.insert(0, "b".repeat(2.3 * MiB));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(warnings.filter((w) => /write refused/.test(w)).length, 0, "under the cap: nothing refused");
    // a further 1 MiB would take it past 5 MiB: that write is refused
    text.insert(0, "c".repeat(1 * MiB));
    await until("a document refusal", () => warnings.some((w) => /write refused: document is/.test(w)), 10000);
    assert.match(warnings.join("\n"), new RegExp(`over the ${5 * MiB}-byte limit`));
    provider.destroy();
    socket.destroy();
    await big.destroy();
});
