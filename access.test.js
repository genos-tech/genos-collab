// Read-only viewers and the access re-check (MIP-714), end to end: a REAL
// Hocuspocus running server.js's access hooks (`accessHooks`), a stub Django
// answering `collab/access/check/`, and the REAL browser client
// (`@hocuspocus/provider`, the version genos-frontend ships) over Node's
// built-in WebSocket. "Persisted" means what the Database extension stored.

import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { HocuspocusProvider, HocuspocusProviderWebsocket, WebSocketStatus } from "@hocuspocus/provider";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc, YjsThreadStore } from "@blocknote/core/yjs";
import { CommentsExtension, DefaultThreadStoreAuth } from "@blocknote/core/comments";
import { yXmlFragmentToProseMirrorRootNode, updateYFragment } from "y-prosemirror";
import { Transform } from "prosemirror-transform";
import jwt from "jsonwebtoken";
import * as Y from "yjs";
import {
    ACCESS_CHECK_UNAVAILABLE,
    OPEN_ATTEMPT_TIMEOUT_MS,
    OPEN_RETRY_DELAYS_MS,
    accessHooks,
    checkAccess,
    checkAccessBatch,
    BATCH_SIZE,
    checkAccessForOpen,
    readOnlyFor,
    archivedFor,

    startAccessRecheck,
    renewConnectionToken,
} from "./access.js";
import { isCommentOnlyUpdate } from "./viewerComments.js";
import { makeTokenVerifier } from "./tokenVerify.js";

const SECRET = "test-shared-secret";
const FRAGMENT = "document-store";
const quiet = { info() {}, warn() {}, error() {} };
const TEST_RETRY_DELAYS_MS = [10, 20];

// A logger that keeps what it was told, by level.
const recorder = () => {
    const lines = { info: [], warn: [], error: [] };
    const log = (level) => (...args) => lines[level].push(args.join(" "));
    return { lines, info: log("info"), warn: log("warn"), error: log("error") };
};

// What Django answers, per `${documentName} ${userId}`: a status, and the
// body for a 200. Missing means 403. `null` means the connection drops. An
// array is a sequence of those, one per request, the last one sticking.
const django = new Map();
const djangoCalls = [];
let djangoRequests = 0; // including the ones Django refused as unauthenticated
let djangoServer;
let batchRoute = true; // false: an api that predates the batch route
let djangoUrl;

const stored = new Map();
let server;
let collabUrl;
let recheck;

const commentStore = new YjsThreadStore("seed", new Y.Doc().getMap("threads"), new DefaultThreadStoreAuth("seed", "editor"));
const editor = BlockNoteEditor.create({ extensions: [CommentsExtension({ threadStore: commentStore, resolveUsers: async () => [] })] });

before(async () => {
    djangoServer = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
            djangoRequests++;
            const token = (req.headers.authorization || "").replace(/^Bearer /, "");
            let userId = "?";
            try {
                userId = jwt.verify(token, SECRET).user_id;
            } catch {
                res.writeHead(401).end();
                return;
            }
            const { document_name, document_names } = JSON.parse(raw);
            if (document_names) {
                // The batched re-check: the same table, one entry per name.
                if (!batchRoute) return res.writeHead(404).end();
                const results = {};
                for (const name of document_names) {
                    const key = `${name} ${userId}`;
                    djangoCalls.push(key);
                    let entry = django.has(key) ? django.get(key) : { status: 403 };
                    if (Array.isArray(entry)) entry = entry.length > 1 ? entry.shift() : entry[0];
                    if (entry === null) return req.socket.destroy();
                    if (entry.status >= 500) return res.writeHead(entry.status).end();
                    results[name] = entry;
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ results }));
            }
            const key = `${document_name} ${userId}`;
            djangoCalls.push(key);
            let answer = django.has(key) ? django.get(key) : { status: 403 };
            if (Array.isArray(answer)) answer = answer.length > 1 ? answer.shift() : answer[0];
            if (answer === null) {
                req.socket.destroy();
                return;
            }
            res.writeHead(answer.status, { "Content-Type": "application/json" });
            res.end(answer.status === 200 ? JSON.stringify(answer.body) : "{}");
        });
    });
    await new Promise((resolve) => djangoServer.listen(0, "127.0.0.1", resolve));
    djangoUrl = `http://127.0.0.1:${djangoServer.address().port}/api/v2`;

    // server.js's own hooks. A long re-check interval: each test sweeps by hand.
    // The open-time retry waits are short here: the real ones are seconds.
    const access = accessHooks({
        secret: SECRET,
        djangoBaseUrl: djangoUrl,
        recheckMs: 3_600_000,
        logger: quiet,
        openRetryDelaysMs: TEST_RETRY_DELAYS_MS,
    });
    recheck = { sweep: access.sweep };
    server = new Hocuspocus({
        port: 0,
        quiet: true,
        debounce: 0,
        // A refused connection's idle timer outlives its socket by this
        // much (Hocuspocus clears it only when a document opens), and keeps
        // the test process up until it fires.
        timeout: 2000,
        ...access.hooks,
        extensions: [
            new Database({
                fetch: async ({ documentName }) => stored.get(documentName) ?? null,
                store: async ({ documentName, state }) => {
                    stored.set(documentName, new Uint8Array(state));
                },
            }),
        ],
    });
    await server.listen();
    collabUrl = `ws://127.0.0.1:${server.address.port}`;
});

after(async () => {
    await server.destroy();
    // fetch keeps its sockets to Django alive; close() would wait on them.
    djangoServer.closeAllConnections();
    await new Promise((resolve) => djangoServer.close(resolve));
});

// Every tab a test opened, closed after it even when an assertion threw
// first — an open socket would keep the run from ever finishing.
const openTabs = new Set();

beforeEach(() => {
    batchRoute = true;
    django.clear();
    djangoCalls.length = 0;
    djangoRequests = 0;
});

afterEach(() => {
    for (const close of openTabs) close();
});

let docCounter = 0;
// A note on the server with a body, and a fresh name per test so one test's
// open connections never meet another's.
function seedNote(text = "hello brave new world") {
    const name = `my-note:${++docCounter}`;
    stored.set(name, Y.encodeStateAsUpdate(blocksToYDoc(editor, [{ type: "paragraph", content: text }], FRAGMENT)));
    return name;
}

const tokenFor = (userId) => jwt.sign({ user_id: userId }, SECRET, { expiresIn: 600 });

const grant = (documentName, userId, roleId) =>
    django.set(`${documentName} ${userId}`, { status: 200, body: { role_id: roleId } });

// An archived project's document (MIP-1938): Django answers Viewer plus `archived: true`.
const grantArchived = (documentName, userId) =>
    django.set(`${documentName} ${userId}`, { status: 200, body: { role_id: 3, archived: true } });

const until = async (what, predicate, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
};

// A browser tab: the real provider, synced. Configured as the editor
// configures it (useCollaborativeBlockNote: no `quiet`, which changes how a
// 4403 is handled), except that the tab owns its socket — a provider built
// from a bare `url` never stops its socket's timers, and the test would
// never exit.
async function open(documentName, userId, doc = new Y.Doc(), token = tokenFor(userId)) {
    const events = { closes: [], denied: [] };
    const socket = new HocuspocusProviderWebsocket({ url: collabUrl, WebSocketPolyfill: WebSocket });
    const provider = new HocuspocusProvider({
        websocketProvider: socket,
        name: documentName,
        document: doc,
        token,
        onClose: ({ event }) => events.closes.push(event.code),
        onAuthenticationFailed: ({ reason }) => events.denied.push(reason),
    });
    const close = () => {
        if (!openTabs.delete(close)) return;
        provider.destroy();
        socket.destroy();
    };
    openTabs.add(close);
    await until(`${userId} to sync ${documentName}`, () => provider.isSynced || events.denied.length > 0);
    return { doc, provider, socket, events, close };
}

const bodyOf = (doc) => doc.getXmlFragment(FRAGMENT).toString();

const persistedBody = (documentName) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored.get(documentName));
    return bodyOf(doc);
};

const persistedThreads = (documentName) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored.get(documentName));
    return [...doc.getMap("threads").keys()];
};

// Edit a replica the way the editor's binding does: ProseMirror transform,
// then y-prosemirror's diff into the fragment.
function edit(doc, change) {
    const fragment = doc.getXmlFragment(FRAGMENT);
    const tr = new Transform(yXmlFragmentToProseMirrorRootNode(fragment, editor.pmSchema));
    change(tr, (word) => {
        let at = -1;
        tr.doc.descendants((node, pos) => {
            if (at < 0 && node.isText && node.text.includes(word)) at = pos + node.text.indexOf(word);
        });
        return at;
    });
    doc.transact(() => updateYFragment(doc, fragment, tr.doc, { mapping: new Map(), isOMark: new Map() }));
}

const typeInto = (doc, text) => edit(doc, (tr, at) => tr.insert(at("brave"), editor.pmSchema.text(text)));

// What the comment button does: a thread in the `threads` map, and a
// comment mark on the selection.
async function comment(doc, userId, word = "brave") {
    const store = new YjsThreadStore(userId, doc.getMap("threads"), new DefaultThreadStoreAuth(userId, "editor"));
    const thread = await store.createThread({ initialComment: { body: [{ type: "paragraph", content: "a note" }] } });
    edit(doc, (tr, at) => tr.addMark(at(word), at(word) + word.length, editor.pmSchema.marks.comment.create({ threadId: thread.id, orphan: false })));
    return thread.id;
}

const settled = (provider) => until("the server to acknowledge", () => provider.unsyncedChanges === 0);

// ---------------------------------------------------------------------------
// Opening

test("an editor's edit is persisted", async () => {
    const name = seedNote();
    grant(name, "ed", 2);
    const tab = await open(name, "ed");
    assert.equal(tab.provider.authorizedScope, "read-write");
    typeInto(tab.doc, "very ");
    await settled(tab.provider);
    await until("the edit to be stored", () => persistedBody(name).includes("very brave"));
    tab.close();
});

test("a viewer's edit is not persisted, and other tabs never see it", async () => {
    const name = seedNote();
    grant(name, "viewer", 3);
    grant(name, "ed", 2);
    const watcher = await open(name, "ed");
    const tab = await open(name, "viewer");
    assert.equal(tab.provider.authorizedScope, "readonly");

    typeInto(tab.doc, "HACKED ");
    // Then a real edit from the editor, so there is something to wait for:
    // once it is stored, the viewer's earlier update has had its turn.
    typeInto(watcher.doc, "very ");
    await settled(watcher.provider);
    await until("the editor's edit to be stored", () => persistedBody(name).includes("very brave"));

    assert.doesNotMatch(persistedBody(name), /HACKED/);
    assert.doesNotMatch(bodyOf(server.documents.get(name)), /HACKED/);
    assert.doesNotMatch(bodyOf(watcher.doc), /HACKED/);
    assert.equal(tab.provider.unsyncedChanges > 0, true, "the refused edit stays unsynced on the viewer's side");
    tab.close();
    watcher.close();
});

test("a viewer's edit sent as a sync step on reconnect is refused too", async () => {
    // An edit made offline reaches the server in sync step 2, not as an
    // update message. Hocuspocus's read-only check covers both; so must the
    // comment exception.
    const name = seedNote();
    grant(name, "viewer", 3);
    const offline = new Y.Doc();
    Y.applyUpdate(offline, stored.get(name));
    typeInto(offline, "OFFLINE ");
    const tab = await open(name, "viewer", offline);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.doesNotMatch(bodyOf(server.documents.get(name)), /OFFLINE/);
    assert.doesNotMatch(persistedBody(name), /OFFLINE/);
    tab.close();
});

test("a task body (role_id null) stays writable; its audience is the project", async () => {
    const name = `task-body:${++docCounter}`;
    django.set(`${name} member`, { status: 200, body: { role_id: null } });
    const tab = await open(name, "member");
    assert.equal(tab.provider.authorizedScope, "read-write");
    tab.doc.getXmlFragment(FRAGMENT).insert(0, [new Y.XmlText("body")]);
    await settled(tab.provider);
    await until("the edit to be stored", () => (stored.get(name) ?? new Uint8Array()).length > 0);
    tab.close();
});

test("a token signed with another secret is refused before Django is asked", async () => {
    const name = seedNote();
    grant(name, "forger", 1);
    const tab = await open(name, "forger", new Y.Doc(), jwt.sign({ user_id: "forger" }, "not-the-secret"));
    assert.deepEqual(tab.events.denied, ["permission-denied"]);
    assert.equal(tab.provider.isSynced, false);
    assert.equal(djangoRequests, 0);
    tab.close();
});

test("refused or unanswered checks still keep the document closed", async () => {
    const name = seedNote();
    django.set(`${name} stranger`, { status: 404 });
    django.set(`${name} blip`, null);
    for (const user of ["stranger", "blip"]) {
        const tab = await open(name, user);
        assert.equal(tab.events.denied.length, 1, user);
        assert.equal(tab.provider.isSynced, false, user);
        tab.close();
    }
});

// ---------------------------------------------------------------------------
// Opening while Django can't answer (MIP-921): a deploy swaps Django's
// containers and the edge answers 502 for a few seconds.

test("an unanswered check is retried, and the document opens once Django answers", async () => {
    const name = seedNote();
    django.set(`${name} u`, [{ status: 502 }, { status: 200, body: { role_id: 2 } }]);
    const tab = await open(name, "u");
    assert.deepEqual(tab.events.denied, []);
    assert.equal(tab.provider.isSynced, true);
    assert.equal(tab.provider.authorizedScope, "read-write");
    assert.equal(djangoCalls.length, 2);
    tab.close();
});

test("a transport error is retried the same way", async () => {
    const name = seedNote();
    django.set(`${name} u`, [null, { status: 200, body: { role_id: 3 } }]);
    const tab = await open(name, "u");
    assert.equal(tab.provider.isSynced, true);
    assert.equal(tab.provider.authorizedScope, "readonly", "the retry's role is applied, not a default");
    assert.equal(djangoCalls.length, 2);
    tab.close();
});

test("still no answer after the retries: refused with a reason the client can tell apart", async () => {
    const name = seedNote();
    django.set(`${name} u`, { status: 502 });
    const tab = await open(name, "u");
    assert.deepEqual(tab.events.denied, [ACCESS_CHECK_UNAVAILABLE]);
    assert.equal(ACCESS_CHECK_UNAVAILABLE, "access-check-unavailable", "the frontend matches this literal");
    assert.equal(tab.provider.isSynced, false);
    assert.equal(djangoCalls.length, 1 + TEST_RETRY_DELAYS_MS.length, "first try plus one per delay");
    tab.close();
});

test("a genuine refusal is not retried and keeps its old reason", async () => {
    const name = seedNote();
    django.set(`${name} stranger`, { status: 404 });
    django.set(`${name} outsider`, { status: 403 });
    django.set(`${name} expired`, { status: 401 });
    for (const user of ["stranger", "outsider", "expired"]) {
        djangoCalls.length = 0;
        const tab = await open(name, user);
        assert.deepEqual(tab.events.denied, ["permission-denied"], user);
        assert.equal(djangoCalls.length, 1, `${user}: asked once`);
        tab.close();
    }
});

// What the editor does about that reason (useCollaborativeBlockNote): the
// provider has already detached itself, so it has to reconnect. Hocuspocus
// leaves the denied socket open and ignores a second Authentication message
// for the same document on it, so `connect()` alone does nothing: the socket
// has to be dropped first.
test("after the unavailable refusal, only a fresh socket re-authenticates", async () => {
    const name = seedNote();
    // The first open uses up three 502s (the try and its two retries).
    django.set(`${name} u`, [{ status: 502 }, { status: 502 }, { status: 502 }, { status: 200, body: { role_id: 2 } }]);
    const tab = await open(name, "u");
    assert.deepEqual(tab.events.denied, [ACCESS_CHECK_UNAVAILABLE]);
    const asked = djangoCalls.length;

    await tab.provider.connect();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(djangoCalls.length, asked, "connect() on the still-open socket reaches Django again");
    assert.equal(tab.provider.isSynced, false);

    tab.socket.disconnect();
    await until("the socket to go down", () => tab.socket.status === WebSocketStatus.Disconnected);
    await tab.provider.connect();
    await until("the document to sync", () => tab.provider.isSynced);
    assert.equal(tab.provider.authorizedScope, "read-write");
    assert.equal(djangoCalls.length, asked + 1);
    tab.close();
});

test("the open-time retries leave room inside Hocuspocus' auth timeout", () => {
    // server.js doesn't set `timeout`, so Hocuspocus' 30 s applies, and a
    // connection that hasn't opened a document by then is closed with 4401,
    // which stops the provider from ever retrying.
    const HOCUSPOCUS_TIMEOUT_MS = 30_000;
    const attempts = OPEN_RETRY_DELAYS_MS.length + 1;
    const waits = OPEN_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    assert.ok(waits >= 2_500 && waits <= 3_500, `about 3 s of waiting, got ${waits} ms`);
    const worstCase = waits + attempts * OPEN_ATTEMPT_TIMEOUT_MS;
    assert.ok(worstCase <= HOCUSPOCUS_TIMEOUT_MS / 2, `worst case ${worstCase} ms`);
});

test("checkAccessForOpen: retries only a no-answer, then reports how many tries it took", async () => {
    const slept = [];
    const sleep = async (ms) => void slept.push(ms);
    const answers = (...statuses) => {
        const calls = [];
        const fetchImpl = async () => {
            calls.push(1);
            const status = statuses.length > 1 ? statuses.shift() : statuses[0];
            return new Response('{"role_id":1}', { status });
        };
        return { calls, fetchImpl };
    };
    const ask = (fetchImpl) =>
        checkAccessForOpen({ baseUrl: "http://x", documentName: "d", token: "t", fetchImpl, sleep, delaysMs: [5, 7], logger: quiet });

    const recovers = answers(502, 200);
    assert.deepEqual(await ask(recovers.fetchImpl), { allow: true, readOnly: false, archived: false });
    assert.equal(recovers.calls.length, 2);
    assert.deepEqual(slept, [5]);

    slept.length = 0;
    const down = answers(502);
    assert.deepEqual(await ask(down.fetchImpl), { allow: null, detail: "status=502", attempts: 3 });
    assert.equal(down.calls.length, 3);
    assert.deepEqual(slept, [5, 7]);

    for (const status of [400, 401, 403, 404]) {
        slept.length = 0;
        const refused = answers(status);
        assert.equal((await ask(refused.fetchImpl)).allow, false, String(status));
        assert.equal(refused.calls.length, 1, `${status} is an answer, not retried`);
        assert.deepEqual(slept, []);
    }
});

test("checkAccessForOpen: a Django that hangs is abandoned at the attempt timeout", async () => {
    const hang = (url, { signal }) =>
        new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const started = Date.now();
    const verdict = await checkAccessForOpen({
        baseUrl: "http://x",
        documentName: "d",
        token: "t",
        fetchImpl: hang,
        sleep: async () => {},
        delaysMs: [1],
        attemptTimeoutMs: 40,
        logger: quiet,
    });
    assert.equal(verdict.allow, null);
    assert.equal(verdict.attempts, 2);
    assert.match(verdict.detail, /timed out after 40ms/);
    assert.ok(Date.now() - started < 1000, "bounded by the timeout, not by Django");
});

// ---------------------------------------------------------------------------
// Viewer comments

test("a viewer can still comment, and the comment is persisted and broadcast", async () => {
    const name = seedNote();
    grant(name, "viewer", 3);
    grant(name, "ed", 2);
    const watcher = await open(name, "ed");
    const tab = await open(name, "viewer");

    const threadId = await comment(tab.doc, "viewer");
    await settled(tab.provider);

    await until("the thread to be stored", () => persistedThreads(name).includes(threadId));
    assert.match(persistedBody(name), new RegExp(threadId), "the comment mark is stored with it");
    await until("the editor to receive it", () => watcher.doc.getMap("threads").has(threadId));
    assert.match(bodyOf(watcher.doc), new RegExp(threadId));
    tab.close();
    watcher.close();
});

test("an archived document is read-only for everyone, comments included", async () => {
    const name = seedNote();
    grantArchived(name, "ed");
    const tab = await open(name, "ed");
    assert.equal(tab.provider.authorizedScope, "readonly");
    // The comment goes first and alone: a refused edit before it would leave the comment waiting on
    // structs the server never applied, which proves nothing about the archive.
    const threadId = await comment(tab.doc, "ed");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(server.documents.get(name).getMap("threads").has(threadId), false);
    typeInto(tab.doc, "HACKED ");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.doesNotMatch(bodyOf(server.documents.get(name)), /HACKED/);
    assert.doesNotMatch(persistedBody(name), /HACKED/);
    tab.close();
});

test("an archive that happens while a note is open takes effect at the next re-check, and a restore undoes it", async () => {
    const name = seedNote();
    grant(name, "u", 1);
    const tab = await open(name, "u");
    assert.equal(tab.provider.authorizedScope, "read-write");

    grantArchived(name, "u");
    await recheck.sweep();
    const connection = server.documents.get(name).getConnections()[0];
    assert.equal(connection.readOnly, true);
    const refused = await comment(tab.doc, "u");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(server.documents.get(name).getMap("threads").has(refused), false);
    typeInto(tab.doc, "HACKED ");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.doesNotMatch(bodyOf(server.documents.get(name)), /HACKED/);

    // Role unchanged but archived dropped: write is back, and so are comments.
    grant(name, "u", 1);
    await recheck.sweep();
    assert.equal(connection.readOnly, false);
    assert.equal(connection.context.archived, false);
    tab.close();
});

test("an archived task body (role null is never writable once archived) is read-only", async () => {
    const name = `task-body:${++docCounter}`;
    grantArchived(name, "member");
    const tab = await open(name, "member");
    assert.equal(tab.provider.authorizedScope, "readonly");
    tab.close();
});

test("a comment carrying a body edit is refused whole", async () => {
    const name = seedNote();
    grant(name, "viewer", 3);
    const tab = await open(name, "viewer");
    tab.doc.transact(() => {
        tab.doc.getMap("threads").set("smuggled", "x");
        typeInto(tab.doc, "HACKED ");
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const live = server.documents.get(name);
    assert.equal(live.getMap("threads").has("smuggled"), false);
    assert.doesNotMatch(bodyOf(live), /HACKED/);
    tab.close();
});

test("isCommentOnlyUpdate: comments, threads and nothing else", async () => {
    const base = blocksToYDoc(editor, [{ type: "paragraph", content: "hello brave new world" }, { type: "paragraph", content: "second" }], FRAGMENT);
    // Some other shared state already in the document.
    base.getMap("meta").set("title", "plan");
    base.getArray("log").push(["opened"]);
    const delta = async (change) => {
        const replica = new Y.Doc();
        Y.applyUpdate(replica, Y.encodeStateAsUpdate(base));
        const sv = Y.encodeStateVector(replica);
        await change(replica);
        return Y.encodeStateAsUpdate(replica, sv);
    };
    const firstText = (doc) => doc.getXmlFragment(FRAGMENT).toArray()[0].toArray()[0].toArray()[0].toArray()[0];
    const allowed = {
        "a comment": (d) => comment(d, "v"),
        "a second, overlapping comment": async (d) => {
            await comment(d, "v");
            await comment(d, "v", "new");
        },
        "nothing": () => {},
    };
    const refused = {
        "typing": (d) => typeInto(d, "x"),
        "deleting text": (d) => edit(d, (tr, at) => tr.delete(at("brave"), at("brave") + 6)),
        "bold": (d) => edit(d, (tr, at) => tr.addMark(at("brave"), at("brave") + 5, editor.pmSchema.marks.bold.create())),
        "a comment plus a character": (d) =>
            edit(d, (tr, at) => {
                tr.addMark(at("brave"), at("brave") + 5, editor.pmSchema.marks.comment.create({ threadId: "t", orphan: false }));
                tr.insert(at("brave"), editor.pmSchema.text("!"));
            }),
        "deleting a block": (d) => d.getXmlFragment(FRAGMENT).toArray()[0].delete(1, 1),
        "a block attribute": (d) => d.getXmlFragment(FRAGMENT).toArray()[0].setAttribute("x", "1"),
        "a format that only starts with comment": (d) => firstText(d).format(0, 3, { commentary: true }),
        "an embed": (d) => firstText(d).insertEmbed(2, { x: 1 }),
        "a value in an existing root map": (d) => d.getMap("meta").set("title", "pwned"),
        "a key deleted from an existing root map": (d) => d.getMap("meta").delete("title"),
        "an entry in an existing root array": (d) => d.getArray("log").push(["edited"]),
        "a new root map": (d) => d.getMap("other").set("a", 1),
        "a new root text": (d) => d.getText("other").insert(0, "x"),
        "a new root fragment": (d) => d.getXmlFragment("other").insert(0, [new Y.XmlText("x")]),
        "something in the threads that is no thread": (d) => d.getMap("threads").set("t", "x"),
    };
    for (const [what, change] of Object.entries(allowed)) {
        assert.equal(isCommentOnlyUpdate(base, await delta(change), "v"), true, what);
    }
    for (const [what, change] of Object.entries(refused)) {
        assert.equal(isCommentOnlyUpdate(base, await delta(change), "v"), false, what);
    }
    // An update whose structs can't integrate yet would be applied later,
    // unchecked.
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(base));
    await comment(replica, "v");
    const gap = Y.encodeStateVector(replica);
    await comment(replica, "v");
    assert.equal(isCommentOnlyUpdate(base, Y.encodeStateAsUpdate(replica, gap), "v"), false, "an update with a gap");
    assert.equal(isCommentOnlyUpdate(base, new Uint8Array([1, 2, 3, 4, 5]), "v"), false, "garbage");
    assert.equal(base.getMap("threads").size, 0, "the document checked against is never changed");
});

test("isCommentOnlyUpdate: words and the name on them are one's own", async () => {
    const base = blocksToYDoc(editor, [{ type: "paragraph", content: "hello brave new world" }], FRAGMENT);
    const storeOf = (doc, userId) =>
        new YjsThreadStore(userId, doc.getMap("threads"), new DefaultThreadStoreAuth(userId, "editor"));
    const words = [{ type: "paragraph", content: "changed" }];
    const theirs = storeOf(base, "other");
    const threadId = (await theirs.createThread({ initialComment: { body: words } })).id;
    const theirComment = theirs.getThread(threadId).comments[0].id;
    await theirs.addReaction({ threadId, commentId: theirComment, emoji: "x" });
    const mine = (await storeOf(base, "v").addComment({ threadId, comment: { body: words } })).id;

    const check = async (change, me = "v") => {
        const replica = new Y.Doc();
        Y.applyUpdate(replica, Y.encodeStateAsUpdate(base));
        const sv = Y.encodeStateVector(replica);
        const threads = replica.getMap("threads");
        const thread = threads.get(threadId);
        await change({ doc: replica, store: storeOf(replica, "v"), threads, thread, comments: thread.get("comments") });
        return isCommentOnlyUpdate(base, Y.encodeStateAsUpdate(replica, sv), me);
    };
    const again = { threadId, commentId: theirComment };

    // What the editor's own store does for a viewer.
    const allowed = {
        "a new thread": ({ store }) => store.createThread({ initialComment: { body: words } }),
        "a reply": ({ store }) => store.addComment({ threadId, comment: { body: words } }),
        "changing one's own comment": ({ store }) =>
            store.updateComment({ threadId, commentId: mine, comment: { body: [], metadata: { a: 1 } } }),
        "deleting one's own comment": ({ store }) => store.deleteComment({ threadId, commentId: mine }),
        "starting a thread and deleting it": async ({ store }) => {
            const { id } = await store.createThread({ initialComment: { body: words } });
            await store.deleteThread({ threadId: id });
        },
        "resolving": ({ store }) => store.resolveThread({ threadId }),
        "resolving and reopening": async ({ store }) => {
            await store.resolveThread({ threadId });
            await store.unresolveThread({ threadId });
        },
        "a reaction": ({ store }) => store.addReaction({ ...again, emoji: "y" }),
        "a reaction put and taken back": async ({ store }) => {
            await store.addReaction({ ...again, emoji: "y" });
            await store.deleteReaction({ ...again, emoji: "y" });
        },
    };
    const copyOf = (comments, i) => {
        const copy = new Y.Map();
        for (const [key, value] of comments.get(i)) {
            if (!(value instanceof Y.AbstractType)) copy.set(key, value);
        }
        copy.set("reactionsByUser", new Y.Map());
        return copy;
    };
    const refused = {
        "another's words": ({ comments }) => comments.get(0).set("body", words.concat(words)),
        "the name on another's comment": ({ comments }) => comments.get(0).set("userId", "v"),
        "the time of another's comment": ({ comments }) => comments.get(0).set("createdAt", 1),
        "another's comment marked as deleted": ({ comments }) => comments.get(0).set("deletedAt", 1),
        "another's comment without its words": ({ comments }) => comments.get(0).delete("body"),
        "deleting another's comment": ({ store }) => store.deleteComment(again),
        "deleting a thread with another's comment": ({ store }) => store.deleteThread({ threadId }),
        "every comment taken out of a thread": ({ comments }) => comments.delete(0, comments.length),
        "all threads taken out": ({ threads }) => threads.clear(),
        "another's reaction taken away": ({ comments }) => comments.get(0).get("reactionsByUser").clear(),
        "all reactions replaced": ({ comments }) => comments.get(0).set("reactionsByUser", new Y.Map()),
        "a reaction in another name": ({ doc }) => storeOf(doc, "other").addReaction({ ...again, emoji: "y" }),
        "a reply in another name": ({ doc }) => storeOf(doc, "other").addComment({ threadId, comment: { body: words } }),
        "a thread in another name": ({ doc }) => storeOf(doc, "other").createThread({ initialComment: { body: words } }),
        "resolving in another name": ({ doc }) => storeOf(doc, "other").resolveThread({ threadId }),
        "one's own comment given another name": ({ comments }) => comments.get(1).set("userId", "other"),
        "another's comment deleted and written again": ({ comments }) => {
            const copy = copyOf(comments, 0);
            copy.set("body", []);
            comments.delete(0);
            comments.insert(0, [copy]);
        },
        "the whole thread replaced by a changed copy": ({ threads, thread, comments }) => {
            const list = new Y.Array();
            list.push([copyOf(comments, 0)]);
            const copy = new Y.Map([["id", thread.get("id")], ["comments", list]]);
            threads.set(threadId, copy);
        },
        "a thread turned into a plain object": ({ threads, thread }) => threads.set(threadId, thread.toJSON()),
        "the comments turned into a plain list": ({ thread }) => thread.set("comments", thread.toJSON().comments),
        "a comment that is a plain object": ({ comments }) => comments.push([{ id: "n", userId: "v", body: [] }]),
        "the id of a thread": ({ thread }) => thread.set("id", "n"),
        "one's own words and another's": ({ comments }) => {
            comments.get(1).set("body", []);
            comments.get(0).set("body", []);
        },
    };
    for (const [what, change] of Object.entries(allowed)) assert.equal(await check(change), true, what);
    for (const [what, change] of Object.entries(refused)) assert.equal(await check(change), false, what);
    // A thread that holds only one's own comments, and ones deleted before, is one's own to delete.
    const own = (await storeOf(base, "v").createThread({ initialComment: { body: words } })).id;
    const reply = (await theirs.addComment({ threadId: own, comment: { body: words } })).id;
    const removeOwn = ({ store }) => store.deleteThread({ threadId: own });
    assert.equal(await check(removeOwn), false, "a thread with another's reply");
    await theirs.deleteComment({ threadId: own, commentId: reply, softDelete: true });
    assert.equal(await check(removeOwn), true, "a thread whose other comments were deleted");
    // The same person in the other spelling of a user id; and nobody.
    const id = "33333333-3333-3333-3333-333333333333";
    const newThread = (me) => ({ doc }) => storeOf(doc, me).createThread({ initialComment: { body: words } });
    assert.equal(await check(newThread(id), id.replaceAll("-", "").toUpperCase()), true, "another spelling");
    assert.equal(await check(newThread(id), undefined), false, "no user");
    assert.equal(await check(newThread(undefined), undefined), false, "no user and no name");
});

test("a viewer's change to another person's comment is refused, and their own comment still arrives", async () => {
    const name = seedNote();
    grant(name, "viewer", 3);
    grant(name, "ed", 2);
    const author = await open(name, "ed");
    const threadId = await comment(author.doc, "ed");
    await settled(author.provider);
    const tab = await open(name, "viewer");
    const wordsOf = (doc) => JSON.stringify(doc.getMap("threads").toJSON()[threadId].comments.map((c) => c.body));
    const before = wordsOf(author.doc);

    tab.doc.getMap("threads").get(threadId).get("comments").get(0).set("body", ["HACKED"]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(wordsOf(server.documents.get(name)), before);
    assert.equal(wordsOf(author.doc), before);
    assert.deepEqual(tab.events.closes, [], "the note stays open");
    tab.close();

    const second = await open(name, "viewer");
    const own = await comment(second.doc, "viewer");
    await settled(second.provider);
    await until("the author to receive the comment", () => author.doc.getMap("threads").has(own));
    second.close();
    author.close();
});

// ---------------------------------------------------------------------------
// The re-check

test("a user who loses access is disconnected at the next re-check", async () => {
    const name = seedNote();
    grant(name, "leaver", 2);
    grant(name, "stayer", 2);
    const leaver = await open(name, "leaver");
    const stayer = await open(name, "stayer");

    django.set(`${name} leaver`, { status: 403 });
    await recheck.sweep();

    await until("the leaver to be closed", () => leaver.events.closes.includes(4403));
    assert.equal(server.documents.get(name).getConnections().some((c) => c.context.userId === "leaver"), false);
    // The one who kept access is untouched and can still write.
    typeInto(stayer.doc, "very ");
    await settled(stayer.provider);
    await until("the stayer's edit to be stored", () => persistedBody(name).includes("very brave"));
    leaver.close();
    stayer.close();
});

test("an expired token is closed with 4401, which the client doesn't retry", async () => {
    const name = seedNote();
    grant(name, "u", 2);
    const tab = await open(name, "u");
    for (const connection of server.documents.get(name).getConnections()) {
        connection.context.token = jwt.sign({ user_id: "u", exp: 1 }, SECRET);
    }
    await recheck.sweep();
    await until("the connection to close", () => tab.events.closes.includes(4401));
    assert.equal(tab.socket.shouldConnect, false);
    tab.close();
});

test("a downgrade to viewer takes effect without a reconnect", async () => {
    const name = seedNote();
    grant(name, "u", 2);
    const tab = await open(name, "u");
    grant(name, "u", 3);
    await recheck.sweep();
    assert.equal(server.documents.get(name).getConnections()[0].readOnly, true);
    typeInto(tab.doc, "HACKED ");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.doesNotMatch(bodyOf(server.documents.get(name)), /HACKED/);

    // ... and an upgrade back, likewise.
    grant(name, "u", 1);
    await recheck.sweep();
    assert.equal(server.documents.get(name).getConnections()[0].readOnly, false);
    tab.close();
});

test("a Django outage keeps open connections as they are", async () => {
    const name = seedNote();
    grant(name, "u", 2);
    const tab = await open(name, "u");
    for (const answer of [null, { status: 500 }, { status: 502 }]) {
        django.set(`${name} u`, answer);
        await recheck.sweep();
    }
    const [connection] = server.documents.get(name).getConnections();
    assert.equal(connection.readOnly, false);
    assert.deepEqual(tab.events.closes, []);
    tab.close();
});

test("a sweep asks once for all of a token's documents, and still cuts off the revoked one", async () => {
    const kept = seedNote();
    const lost = seedNote();
    grant(kept, "u", 2);
    grant(lost, "u", 2);
    const token = jwt.sign({ user_id: "u" }, SECRET);
    const a = await open(kept, "u");
    const b = await open(lost, "u");
    for (const name of [kept, lost]) {
        for (const connection of server.documents.get(name).getConnections()) connection.context.token = token;
    }
    django.set(`${lost} u`, { status: 404 });
    djangoRequests = 0;
    await recheck.sweep();
    assert.equal(djangoRequests, 1);
    await until("the revoked document to close", () => b.events.closes.includes(4403));
    assert.deepEqual(a.events.closes, []);
    a.close();
    b.close();
});

test("an api without the batch route is asked one by one", async () => {
    const name = seedNote();
    grant(name, "u", 2);
    const tab = await open(name, "u");
    batchRoute = false;
    django.set(`${name} u`, { status: 403 });
    djangoRequests = 0;
    await recheck.sweep();
    await until("the connection to close", () => tab.events.closes.includes(4403));
    assert.equal(djangoRequests, 2, "the batch, then the single check");
    tab.close();
});

test("one document the api fails on does not leave the user's others unanswered (MIP-2797)", async () => {
    const [broken, lost, kept] = [seedNote(), seedNote(), seedNote()];
    const token = jwt.sign({ user_id: "u" }, SECRET);
    const tabs = [];
    for (const name of [broken, lost, kept]) {
        grant(name, "u", 2);
        tabs.push(await open(name, "u"));
        for (const connection of server.documents.get(name).getConnections()) connection.context.token = token;
    }
    const [a, b, c] = tabs;
    django.set(`${broken} u`, { status: 500 }); // the batch route answers 500 as a whole
    django.set(`${lost} u`, { status: 404 });
    grant(kept, "u", 3);
    djangoRequests = 0;
    await recheck.sweep();
    assert.equal(djangoRequests, 4, "the batch, then one single check each");
    await until("the revoked document to close", () => b.events.closes.includes(4403));
    assert.equal([...server.documents.get(kept).getConnections()][0].readOnly, true);
    assert.deepEqual(a.events.closes, []);
    assert.deepEqual(c.events.closes, []);
    tabs.forEach((tab) => tab.close());
});

test("a batch's verdicts: refused, unanswered, unusable", async () => {
    const ask = (response) =>
        checkAccessBatch({
            baseUrl: "http://x",
            documentNames: ["a:1", "b:2"],
            token: "t",
            fetchImpl: async () => response(),
        });
    const all = async (response) => [...(await ask(response)).values()].map((v) => v.allow);
    assert.deepEqual(await all(() => new Response("", { status: 401 })), [false, false]);
    assert.deepEqual(await all(() => new Response("", { status: 502 })), [null, null]);
    assert.deepEqual(await all(() => new Response("", { status: 429 })), [null, null]);
    assert.deepEqual(await all(() => new Response("", { status: 503 })), [null, null]);
    for (const status of [400, 403, 404, 500]) {
        assert.equal(await ask(() => new Response("", { status })), null, String(status));
    }
    assert.equal(await ask(() => new Response("<html>", { status: 200 })), null);
    // A name the answer leaves out is no answer, never an allow.
    const partial = await ask(() => Response.json({ results: { "a:1": { status: 200, body: { role_id: 3 } } } }));
    assert.deepEqual(partial.get("a:1"), { allow: true, readOnly: true, archived: false });
    assert.equal(partial.get("b:2").allow, null);
    const archived = await ask(() => Response.json({ results: { "a:1": { status: 200, body: { role_id: 1, archived: true } } } }));
    assert.deepEqual(archived.get("a:1"), { allow: true, readOnly: true, archived: true });
});

test("more documents than one batch holds are split", async () => {
    const names = Array.from({ length: BATCH_SIZE + 5 }, (_, i) => `task-body:${i + 1}`);
    const { instance } = fakeInstance(names);
    for (const document of instance.documents.values()) {
        const [connection] = document.getConnections();
        connection.context.token = "one";
        document.getConnections = () => [connection];
    }
    const sizes = [];
    const checkMany = async (documentNames) => {
        sizes.push(documentNames.length);
        return new Map(documentNames.map((n) => [n, { allow: true, readOnly: false }]));
    };
    const check = async () => assert.fail("nothing is asked singly");
    const sweeper = startAccessRecheck({ instance, check, checkMany, intervalMs: 3_600_000, logger: quiet });
    await sweeper.sweep();
    sweeper.stop();
    assert.deepEqual(sizes, [BATCH_SIZE, 5]);
});

// A sweep over many documents during a deploy used to log one error per
// document, every minute (MIP-921). Fake connections: this is about the log.
function fakeInstance(documents) {
    const closed = [];
    const instance = {
        documents: new Map(
            documents.map((name) => {
                const connection = {
                    context: { userId: "u", token: `t-${name}` },
                    readOnly: false,
                    close: (why) => closed.push([name, why.code]),
                };
                return [name, { name, getConnections: () => [connection] }];
            }),
        ),
    };
    return { instance, closed };
}

test("a connection whose checks are refused for too many requests closes after three in a row", async () => {
    for (const batched of [true, false]) {
        const log = recorder();
        const { instance, closed } = fakeInstance(["my-note:1"]);
        let status = 429;
        const body = () => (batched ? { results: { "my-note:1": { status: 200, body: { role_id: 2 } } } } : { role_id: 2 });
        const ask = {
            baseUrl: "http://x",
            token: "t",
            fetchImpl: async () => new Response(JSON.stringify(status === 200 ? body() : {}), { status }),
        };
        const sweeper = startAccessRecheck({
            instance,
            check: (documentName) => checkAccess({ ...ask, documentName }),
            checkMany: batched ? (documentNames) => checkAccessBatch({ ...ask, documentNames }) : undefined,
            intervalMs: 3_600_000,
            logger: log,
        });
        const answers = async (...statuses) => {
            for (status of statuses) await sweeper.sweep();
        };
        await answers(429, 429, 200, 429, 429);
        assert.deepEqual(closed, [], "a real answer starts the count again");
        await answers(503, 503, 503, 503);
        assert.deepEqual(closed, [], "an outage closes nothing");
        await answers(429);
        assert.deepEqual(closed, [["my-note:1", 4205]]);
        sweeper.stop();
        assert.equal(log.lines.warn.filter((line) => line.includes("throttled")).length, 1);
    }
});

test("a sweep that can't reach Django logs one summary, not a line per document", async () => {
    const log = recorder();
    const { instance, closed } = fakeInstance(["task-body:1", "task-body:2", "my-note:3"]);
    const check = (documentName, token) =>
        checkAccess({
            baseUrl: "http://x",
            documentName,
            token,
            fetchImpl: async () => new Response("", { status: 502 }),
            logger: log,
        });
    const sweeper = startAccessRecheck({ instance, check, intervalMs: 3_600_000, logger: log });
    await sweeper.sweep();
    sweeper.stop();

    assert.deepEqual(log.lines.error, [], "no per-document error lines");
    assert.equal(log.lines.warn.length, 1);
    assert.match(log.lines.warn[0], /3 of 3 access checks/);
    assert.match(log.lines.warn[0], /status=502 x3/);
    assert.deepEqual(closed, [], "and nobody is dropped");
});

test("a sweep with every check answered logs no summary", async () => {
    const log = recorder();
    const { instance } = fakeInstance(["task-body:1", "task-body:2"]);
    const check = async () => ({ allow: true, readOnly: false });
    const sweeper = startAccessRecheck({ instance, check, intervalMs: 3_600_000, logger: log });
    await sweeper.sweep();
    sweeper.stop();
    assert.deepEqual(log.lines, { info: [], warn: [], error: [] });
});

test("a real refusal in a sweep is still logged per user and document, next to the summary", async () => {
    const log = recorder();
    const { instance, closed } = fakeInstance(["task-body:1", "task-body:2", "my-note:3"]);
    const check = async (documentName) => {
        if (documentName === "task-body:1") return { allow: false, code: 4403, reason: "Forbidden" };
        if (documentName === "task-body:2") return { allow: null, detail: "status=502" };
        return { allow: true, readOnly: false };
    };
    const sweeper = startAccessRecheck({ instance, check, intervalMs: 3_600_000, logger: log });
    await sweeper.sweep();
    sweeper.stop();

    assert.deepEqual(closed, [["task-body:1", 4403]]);
    assert.equal(log.lines.warn.length, 2);
    assert.ok(log.lines.warn.some((line) => /revoked user=u doc=task-body:1 code=4403/.test(line)));
    assert.ok(log.lines.warn.some((line) => /1 of 3 access checks/.test(line)));
});

test("a connection with no token to re-check with is closed", async () => {
    const name = seedNote();
    grant(name, "u", 2);
    const tab = await open(name, "u");
    for (const connection of server.documents.get(name).getConnections()) delete connection.context.token;
    await recheck.sweep();
    await until("the connection to close", () => tab.events.closes.includes(4401));
    assert.equal(djangoRequests, 1, "only the check at open");
    tab.close();
});

test("two tabs with one token are checked once per sweep", async () => {
    const name = seedNote();
    grant(name, "u", 2);
    const token = tokenFor("u");
    const tabs = [await open(name, "u"), await open(name, "u")];
    for (const connection of server.documents.get(name).getConnections()) connection.context.token = token;
    djangoCalls.length = 0;
    await recheck.sweep();
    assert.deepEqual(djangoCalls, [`${name} u`]);
    tabs.forEach((tab) => tab.close());
});

// ---------------------------------------------------------------------------
// Django's answer

test("archivedFor: only an explicit true counts, and an archived document is read-only whatever the role", () => {
    assert.equal(archivedFor({ role_id: 3, archived: true }), true);
    assert.equal(archivedFor({ role_id: 1 }), false);
    assert.equal(archivedFor({ role_id: 1, archived: "yes" }), false);
    assert.equal(archivedFor(undefined), false);
});

test("readOnlyFor: write needs a role Django named as owner or editor", () => {
    assert.equal(readOnlyFor({ role_id: 1 }), false);
    assert.equal(readOnlyFor({ role_id: 2 }), false);
    assert.equal(readOnlyFor({ role_id: null }), false, "task-body");
    for (const body of [{ role_id: 3 }, { role_id: 4 }, { role_id: "2" }, {}, null, undefined, "ok", []]) {
        assert.equal(readOnlyFor(body), true, JSON.stringify(body));
    }
});

test("checkAccess maps every status, and reads an unparseable 200 as read-only", async () => {
    const answer = (status, text = "{}") => async () => new Response(text, { status });
    const ask = (fetchImpl) => checkAccess({ baseUrl: "http://x", documentName: "d", token: "t", fetchImpl, logger: quiet });
    assert.deepEqual(await ask(answer(200, '{"role_id":2}')), { allow: true, readOnly: false, archived: false });
    assert.deepEqual(await ask(answer(200, "not json")), { allow: true, readOnly: true, archived: false });
    assert.deepEqual(await ask(answer(401)), { allow: false, code: 4401, reason: "Unauthorized" });
    for (const status of [400, 403, 404]) {
        assert.deepEqual(await ask(answer(status)), { allow: false, code: 4403, reason: "Forbidden" }, String(status));
    }
    for (const status of [302, 500, 503]) {
        assert.deepEqual(await ask(answer(status)), { allow: null, detail: `status=${status}` }, String(status));
    }
    assert.deepEqual(await ask(answer(429)), { allow: null, detail: "status=429", throttled: true });
    assert.deepEqual(
        await ask(async () => {
            throw new Error("ECONNREFUSED");
        }),
        { allow: null, detail: "fetch failed: ECONNREFUSED" },
    );
});

test("checkAccess does not log a no-answer itself; its caller decides how loudly", async () => {
    const log = recorder();
    const verdict = await checkAccess({
        baseUrl: "http://x",
        documentName: "task-body:1211",
        token: "t",
        fetchImpl: async () => new Response("", { status: 502 }),
        logger: log,
    });
    assert.equal(verdict.allow, null);
    assert.deepEqual(log.lines, { info: [], warn: [], error: [] });
});

// ---------------------------------------------------------------------------
// Server-only comment metadata (`via`): only the server's own writes may carry it

const VIA = { kind: "oauth", app: "claude" };
const COMMENT_BODY = [{ type: "paragraph", content: "a note" }];

// A comment the way the editor's own store writes it, with metadata the editor never sets.
async function commentWithMetadata(doc, userId, metadata, threadMetadata) {
    const store = new YjsThreadStore(userId, doc.getMap("threads"), new DefaultThreadStoreAuth(userId, "editor"));
    const thread = await store.createThread({ initialComment: { body: COMMENT_BODY, metadata }, metadata: threadMetadata });
    return thread.id;
}

const firstComment = (doc, threadId) => doc.getMap("threads").get(threadId).get("comments").get(0);
const metadataOf = (doc, threadId) => firstComment(doc, threadId).get("metadata");

const persistedDoc = (documentName) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored.get(documentName));
    return doc;
};

// What the API's reply-thread / create-thread do: a direct connection and a transaction whose
// origin is a string, not a connection.
async function serverWrites(documentName, write) {
    const connection = await server.openDirectConnection(documentName, { userId: "genos-api" });
    try {
        await connection.transact((doc) => doc.transact(() => write(doc), "api-thread-write"), "api-thread-write");
    } finally {
        await connection.disconnect();
    }
}

test("an editor cannot give its own comment a `via`", async () => {
    const name = seedNote();
    grant(name, "ed", 2);
    grant(name, "watcher", 2);
    const watcher = await open(name, "watcher");
    const tab = await open(name, "ed");

    const threadId = await commentWithMetadata(tab.doc, "ed", { via: VIA });
    await settled(tab.provider);

    await until("the thread to reach the server", () => server.documents.get(name).getMap("threads").has(threadId));
    await until("the server to take the via back", () => metadataOf(server.documents.get(name), threadId) === undefined);
    await until("the watcher to lose it", () => watcher.doc.getMap("threads").has(threadId) && metadataOf(watcher.doc, threadId) === undefined);
    await until("the sender to lose it", () => metadataOf(tab.doc, threadId) === undefined);
    await until("the stored copy to lose it", () => persistedThreads(name).includes(threadId) && metadataOf(persistedDoc(name), threadId) === undefined);
    // The comment itself is untouched.
    assert.deepEqual(firstComment(server.documents.get(name), threadId).get("body"), COMMENT_BODY);
    tab.close();
    watcher.close();
});

test("a viewer cannot give its own comment a `via` either", async () => {
    const name = seedNote();
    grant(name, "viewer", 3);
    const tab = await open(name, "viewer");

    const threadId = await commentWithMetadata(tab.doc, "viewer", { via: VIA });
    await settled(tab.provider);

    await until("the comment to be stored", () => persistedThreads(name).includes(threadId));
    await until("the via to be taken back", () => metadataOf(persistedDoc(name), threadId) === undefined);
    assert.equal(metadataOf(server.documents.get(name), threadId), undefined);
    tab.close();
});

test("a client reply cannot carry a `via`, other metadata stays", async () => {
    const name = seedNote();
    grant(name, "ed", 2);
    const tab = await open(name, "ed");
    const threadId = await comment(tab.doc, "ed");
    await settled(tab.provider);

    const store = new YjsThreadStore("ed", tab.doc.getMap("threads"), new DefaultThreadStoreAuth("ed", "editor"));
    await store.addComment({ threadId, comment: { body: COMMENT_BODY, metadata: { via: VIA, other: 1 } } });
    await settled(tab.provider);

    const reply = () => server.documents.get(name).getMap("threads").get(threadId).get("comments").get(1);
    await until("the reply to arrive without its via", () => {
        const c = server.documents.get(name).getMap("threads").get(threadId).get("comments");
        return c.length === 2 && reply().get("metadata")?.via === undefined;
    });
    assert.deepEqual(reply().get("metadata"), { other: 1 });
    tab.close();
});

test("a `via` smuggled in a thread's own metadata, or as a nested type, is removed too", async () => {
    const name = seedNote();
    grant(name, "ed", 2);
    const tab = await open(name, "ed");

    const nested = new Y.Map();
    nested.set("via", VIA);
    const a = await commentWithMetadata(tab.doc, "ed", undefined, { via: VIA });
    const b = await commentWithMetadata(tab.doc, "ed");
    firstComment(tab.doc, b).set("metadata", nested);
    await settled(tab.provider);

    const live = () => server.documents.get(name).getMap("threads");
    await until("both threads to arrive clean", () => live().has(a) && live().has(b) && live().get(a).get("metadata") === undefined && firstComment(server.documents.get(name), b).get("metadata") === undefined);
    tab.close();
});

test("the server's own `via` survives, reaches the tabs and is stored", async () => {
    const name = seedNote();
    grant(name, "ed", 2);
    const tab = await open(name, "ed");

    let threadId;
    await serverWrites(name, (doc) => {
        const store = new YjsThreadStore("owner", doc.getMap("threads"), new DefaultThreadStoreAuth("owner", "comment"));
        store.createThread({ initialComment: { body: COMMENT_BODY, metadata: { via: VIA } } }).then((t) => (threadId = t.id));
    });
    await until("the tab to receive the thread", () => threadId && tab.doc.getMap("threads").has(threadId));
    assert.deepEqual(metadataOf(tab.doc, threadId), { via: VIA });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(metadataOf(server.documents.get(name), threadId), { via: VIA });
    assert.deepEqual(metadataOf(persistedDoc(name), threadId), { via: VIA });
    assert.deepEqual(metadataOf(tab.doc, threadId), { via: VIA });
    tab.close();
});

test("a person's resolve, reply or reaction on a server-written thread leaves its `via`", async () => {
    const name = seedNote();
    grant(name, "ed", 2);
    const tab = await open(name, "ed");
    let threadId;
    await serverWrites(name, (doc) => {
        const store = new YjsThreadStore("owner", doc.getMap("threads"), new DefaultThreadStoreAuth("owner", "comment"));
        store.createThread({ initialComment: { body: COMMENT_BODY, metadata: { via: VIA } } }).then((t) => (threadId = t.id));
    });
    await until("the tab to receive the thread", () => threadId && tab.doc.getMap("threads").has(threadId));

    const store = new YjsThreadStore("ed", tab.doc.getMap("threads"), new DefaultThreadStoreAuth("ed", "editor"));
    await store.addComment({ threadId, comment: { body: COMMENT_BODY } });
    await store.resolveThread({ threadId });
    await store.addReaction({ threadId, commentId: firstComment(tab.doc, threadId).get("id"), emoji: "x" });
    await settled(tab.provider);
    await new Promise((resolve) => setTimeout(resolve, 150));

    const live = server.documents.get(name);
    assert.equal(live.getMap("threads").get(threadId).get("comments").length, 2);
    assert.equal(live.getMap("threads").get(threadId).get("resolved"), true);
    assert.deepEqual(metadataOf(live, threadId), { via: VIA });
    assert.deepEqual(metadataOf(tab.doc, threadId), { via: VIA });
    tab.close();
});

test("a comment with no metadata is left alone", async () => {
    const name = seedNote();
    grant(name, "ed", 2);
    const tab = await open(name, "ed");
    const threadId = await comment(tab.doc, "ed");
    await settled(tab.provider);
    await until("the thread to be stored", () => persistedThreads(name).includes(threadId));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(metadataOf(server.documents.get(name), threadId), undefined);
    assert.deepEqual(firstComment(server.documents.get(name), threadId).get("body"), [{ type: "paragraph", content: "a note" }]);
    tab.close();
});

// MIP-2242: the browser token lives 30 minutes, so an open editor sends a fresh one.
test("a fresh token sent over the open connection replaces the stored one", async () => {
    const name = seedNote();
    grant(name, "u", 1);
    const tab = await open(name, "u");
    const connection = server.documents.get(name).getConnections()[0];
    const old = connection.context.token;
    const fresh = jwt.sign({ user_id: "u", n: 2 }, SECRET, { expiresIn: 1800 });
    tab.provider.sendStateless(JSON.stringify({ type: "token", token: fresh }));
    await until("the token to be replaced", () => connection.context.token === fresh);
    assert.notEqual(old, fresh);
    tab.close();
});

test("a renewal for another user, a forged one and an expired one are refused", () => {
    const connection = { context: { userId: "u", token: "old" } };
    const warnings = [];
    const logger = { warn: (m) => warnings.push(m) };
    const send = (token) =>
        renewConnectionToken({ connection, payload: JSON.stringify({ type: "token", token }), secret: SECRET, logger });
    assert.equal(send(jwt.sign({ user_id: "someone-else" }, SECRET, { expiresIn: 600 })), false);
    assert.equal(send(jwt.sign({ user_id: "u" }, "not-the-secret", { expiresIn: 600 })), false);
    assert.equal(send(jwt.sign({ user_id: "u" }, SECRET, { expiresIn: -10 })), false);
    assert.equal(renewConnectionToken({ connection, payload: "not json", secret: SECRET, logger }), false);
    assert.equal(connection.context.token, "old");
    assert.equal(warnings.length, 1);
});

test("a renewal is checked by the same HS256/RS256 verifier the connection opened with (MIP-2243)", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const verifyToken = makeTokenVerifier({ publicKey, acceptHs256: false });
    const connection = { context: { userId: "u", token: "old" } };
    const logger = { warn: () => {} };
    const send = (token) =>
        renewConnectionToken({ connection, payload: JSON.stringify({ type: "token", token }), verifyToken, logger });
    assert.equal(send(jwt.sign({ user_id: "u" }, SECRET, { expiresIn: 600 })), false);
    const fresh = jwt.sign({ user_id: "u" }, privateKey, { algorithm: "RS256", expiresIn: 600 });
    assert.equal(send(fresh), true);
    assert.equal(connection.context.token, fresh);
});
