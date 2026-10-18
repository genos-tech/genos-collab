// Read-only viewers and the access re-check (MIP-714), end to end: a REAL
// Hocuspocus running server.js's access hooks (`accessHooks`), a stub Django
// answering `collab/access/check/`, and the REAL browser client
// (`@hocuspocus/provider`, the version genos-frontend ships) over Node's
// built-in WebSocket. "Persisted" means what the Database extension stored.

import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc } from "@blocknote/core/yjs";
import { CommentsExtension, DefaultThreadStoreAuth, YjsThreadStore } from "@blocknote/core/comments";
import { yXmlFragmentToProseMirrorRootNode, updateYFragment } from "y-prosemirror";
import { Transform } from "prosemirror-transform";
import jwt from "jsonwebtoken";
import * as Y from "yjs";
import { accessHooks, checkAccess, readOnlyFor } from "./access.js";
import { isCommentOnlyUpdate } from "./viewerComments.js";

const SECRET = "test-shared-secret";
const FRAGMENT = "document-store";
const quiet = { info() {}, warn() {}, error() {} };

// What Django answers, per `${documentName} ${userId}`: a status, and the
// body for a 200. Missing means 403. `null` means the connection drops.
const django = new Map();
const djangoCalls = [];
let djangoRequests = 0; // including the ones Django refused as unauthenticated
let djangoServer;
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
            const { document_name } = JSON.parse(raw);
            const key = `${document_name} ${userId}`;
            djangoCalls.push(key);
            const answer = django.has(key) ? django.get(key) : { status: 403 };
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
    const access = accessHooks({ secret: SECRET, djangoBaseUrl: djangoUrl, recheckMs: 3_600_000, logger: quiet });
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
    assert.equal(tab.events.denied.length, 1);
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
        "a reply or resolve (threads only)": (d) => d.getMap("threads").set("t", "x"),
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
    };
    for (const [what, change] of Object.entries(allowed)) {
        assert.equal(isCommentOnlyUpdate(base, await delta(change)), true, what);
    }
    for (const [what, change] of Object.entries(refused)) {
        assert.equal(isCommentOnlyUpdate(base, await delta(change)), false, what);
    }
    // An update whose structs can't integrate yet would be applied later,
    // unchecked.
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(base));
    replica.getMap("threads").set("a", 1);
    const gap = Y.encodeStateVector(replica);
    replica.getMap("threads").set("b", 2);
    assert.equal(isCommentOnlyUpdate(base, Y.encodeStateAsUpdate(replica, gap)), false, "an update with a gap");
    assert.equal(isCommentOnlyUpdate(base, new Uint8Array([1, 2, 3, 4, 5])), false, "garbage");
    assert.equal(base.getMap("threads").size, 0, "the document checked against is never changed");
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
    assert.deepEqual(await ask(answer(200, '{"role_id":2}')), { allow: true, readOnly: false });
    assert.deepEqual(await ask(answer(200, "not json")), { allow: true, readOnly: true });
    assert.deepEqual(await ask(answer(401)), { allow: false, code: 4401, reason: "Unauthorized" });
    for (const status of [400, 403, 404]) {
        assert.deepEqual(await ask(answer(status)), { allow: false, code: 4403, reason: "Forbidden" }, String(status));
    }
    for (const status of [302, 429, 500, 503]) {
        assert.deepEqual(await ask(answer(status)), { allow: null }, String(status));
    }
    assert.deepEqual(
        await ask(async () => {
            throw new Error("ECONNREFUSED");
        }),
        { allow: null },
    );
});
