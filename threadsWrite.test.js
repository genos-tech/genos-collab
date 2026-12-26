// Tests for the comment writes (MIP-1100): reply-thread and resolve-thread.
// A REAL Hocuspocus with an in-memory Database. Threads are built the way the
// editor builds them (BlockNote's own YjsThreadStore), and what the endpoints
// write is checked against what that same store writes: key for key, then by
// letting a fresh editor store carry on with the thread (reply, resolve,
// un-resolve), then through a connected provider that has the doc open.
//
// This proves the Yjs documents are compatible. It does not render a note in a
// browser: nothing here mounts BlockNote's UI.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc, YjsThreadStore } from "@blocknote/core/yjs";
import { DefaultThreadStoreAuth } from "@blocknote/core/comments";
import jwt from "jsonwebtoken";
import * as Y from "yjs";
import { INTERNAL_AUDIENCE } from "./bodyReplace.js";
import {
    REPLY_THREAD_PATH,
    RESOLVE_THREAD_PATH,
    commentBodyFromText,
    handleReplyThread,
    handleResolveThread,
} from "./threadsWrite.js";

const SECRET = "test-collab-internal-secret";
const FRAGMENT = "document-store";
const quiet = { info() {}, warn() {}, error() {} };
const editor = BlockNoteEditor.create();

const AUTHOR = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

const stored = new Map();
let server;
let baseUrl;

const loadState = async (name) => stored.get(name) ?? null;

before(async () => {
    server = new Hocuspocus({
        port: 0,
        quiet: true,
        async onRequest({ request, response, instance }) {
            const path = (request.url || "").split("?")[0];
            const handler = { [REPLY_THREAD_PATH]: handleReplyThread, [RESOLVE_THREAD_PATH]: handleResolveThread }[path];
            if (!handler) return;
            const { status, body } = await handler({ request, instance, loadState, secret: SECRET, logger: quiet });
            response.writeHead(status, { "Content-Type": "application/json" });
            response.end(JSON.stringify(body));
            throw null;
        },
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
    baseUrl = `http://127.0.0.1:${server.address.port}`;
});

after(async () => {
    await server.destroy();
});

const token = (claims = {}) => jwt.sign({ aud: INTERNAL_AUDIENCE, ...claims }, SECRET, { expiresIn: 60 });
const send = (path, body, tok = token()) =>
    fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
        body: JSON.stringify(body),
    });
const reply = (body, tok) => send(REPLY_THREAD_PATH, body, tok);
const resolve = (body, tok) => send(RESOLVE_THREAD_PATH, body, tok);

const storeFor = (doc, userId, role = "editor") =>
    new YjsThreadStore(userId, doc.getMap("threads"), new DefaultThreadStoreAuth(userId, role));

// The body a comment composer stores: `newCommentEditor.document`, full blocks.
const composerBody = (text) => [
    {
        id: "b1",
        type: "paragraph",
        props: { backgroundColor: "default", textColor: "default", textAlignment: "left" },
        content: [{ type: "text", text, styles: {} }],
        children: [],
    },
];

let counter = 0;
// A persisted note with one thread started by AUTHOR through the real store.
const noteWithThread = async (prefix = "task-note") => {
    counter += 1;
    const name = `${prefix}:${900 + counter}`;
    const doc = blocksToYDoc(editor, [{ type: "paragraph", content: "Retention is 180 days." }], FRAGMENT);
    const thread = await storeFor(doc, AUTHOR).createThread({ initialComment: { body: composerBody("why 180?") } });
    stored.set(name, Y.encodeStateAsUpdate(doc));
    return { name, threadId: thread.id };
};

const reload = (name) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored.get(name));
    return doc;
};

// The shape of a Y.Map entry: its keys and the kind of each value, ids and times aside.
const kind = (v) => (v instanceof Y.Map ? "map" : v instanceof Y.Array ? "array" : v === undefined ? "undefined" : typeof v);
const shape = (yMap) => Object.fromEntries([...yMap.keys()].sort().map((k) => [k, kind(yMap.get(k))]));

test("a reply is a comment exactly as the editor's own addComment writes it", async () => {
    const { name, threadId } = await noteWithThread();
    const res = await reply({ documentName: name, threadId, userId: OWNER, text: "Because the audit needs six months." });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.equal(out.commentCount, 2);
    assert.equal(out.threadResolved, false);

    const doc = reload(name);
    const yThread = doc.getMap("threads").get(threadId);
    const comments = yThread.get("comments");
    assert.equal(comments.length, 2);
    const mine = comments.get(1);

    // What the real editor store appends for the same reply, on a twin of the document.
    const twin = reload(name);
    const twinThread = twin.getMap("threads").get(threadId);
    await storeFor(twin, OWNER).addComment({
        threadId,
        comment: { body: composerBody("Because the audit needs six months.") },
    });
    const real = twinThread.get("comments").get(twinThread.get("comments").length - 1);

    assert.deepEqual(shape(mine), shape(real));
    assert.equal(mine.get("id"), out.commentId);
    assert.match(mine.get("id"), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(mine.get("userId"), OWNER);
    assert.equal(typeof mine.get("createdAt"), "number");
    assert.equal(mine.get("updatedAt"), mine.get("createdAt"));
    assert.equal(mine.get("deletedAt"), undefined);
    assert.ok(mine.get("reactionsByUser") instanceof Y.Map);
    assert.equal(mine.get("reactionsByUser").size, 0);
    assert.equal(mine.get("metadata"), undefined);
    assert.deepEqual(shape(yThread), shape(twinThread), "the thread map keeps the same keys");
    assert.ok(yThread.get("updatedAt") >= yThread.get("createdAt"));
    assert.deepEqual(
        Object.keys(mine.get("body")[0]).sort(),
        Object.keys(composerBody("x")[0]).sort(),
        "the body has the composer's block shape",
    );
    assert.equal(mine.get("body")[0].content[0].text, "Because the audit needs six months.");
});

test("an editor store carries on with a thread the endpoint wrote to: reply, resolve, un-resolve", async () => {
    const { name, threadId } = await noteWithThread("my-note");
    await reply({ documentName: name, threadId, userId: OWNER, text: "first from the api" });

    const doc = reload(name);
    const store = storeFor(doc, OTHER);
    const thread = store.getThread(threadId);
    assert.equal(thread.comments.length, 2);
    assert.equal(thread.comments[1].userId, OWNER);
    assert.equal(thread.comments[1].body[0].content[0].text, "first from the api");

    await store.addComment({ threadId, comment: { body: composerBody("editor reply") } });
    await store.resolveThread({ threadId });
    assert.equal(store.getThread(threadId).resolved, true);
    await store.unresolveThread({ threadId });
    assert.equal(store.getThread(threadId).resolved, false);
    assert.equal(store.getThread(threadId).comments.length, 3);
});

test("a reply is one paragraph per line, plain text only, and the body is the composer's shape", () => {
    const body = commentBodyFromText("line one\n\n  line two  \r\nline <b>three</b> **x**");
    assert.equal(body.length, 3);
    assert.deepEqual(
        body.map((b) => b.type),
        ["paragraph", "paragraph", "paragraph"],
    );
    assert.equal(body[1].content[0].text, "line two");
    assert.equal(body[2].content[0].text, "line <b>three</b> **x**", "markup is text, not formatting");
    assert.deepEqual(body[0].content[0].styles, {});
    assert.deepEqual(Object.keys(body[0]).sort(), ["children", "content", "id", "props", "type"]);
    assert.deepEqual(body[0].props, { backgroundColor: "default", textColor: "default", textAlignment: "left" });
    assert.notEqual(body[0].id, body[1].id);
    assert.throws(() => commentBodyFromText("   \n "), /text is empty/);
    assert.throws(() => commentBodyFromText("x".repeat(8001)), /longer than/);
    assert.throws(() => commentBodyFromText(Array(51).fill("a").join("\n")), /more than 50 lines/);
    assert.throws(() => commentBodyFromText(["a"]), /must be a string/);
});

test("how a reply arrived is stored as the reduced marker, and nothing else may be stored", async () => {
    const { name, threadId } = await noteWithThread();
    const via = { via: { kind: "oauth", app: "claude" } };
    const ok = await reply({ documentName: name, threadId, userId: OWNER, text: "hi", metadata: via });
    assert.equal(ok.status, 200);
    const comments = reload(name).getMap("threads").get(threadId).get("comments");
    assert.deepEqual(comments.get(1).get("metadata"), via);

    for (const metadata of [
        { via: { kind: "oauth", app: "claude", client_name: "my-laptop-claude" } },
        { via: { kind: "api_key", key_name: "secret name" } },
        { via: { kind: "oauth", connection_id: "abc" } },
        { via: { kind: "weird" } },
        { via: { kind: "oauth", app: "Not A Family!" } },
        { via: { kind: "oauth", app: 7 } },
        { via: "oauth" },
        { via: ["api_key"] },
        { other: 1 },
        { via: { kind: "api_key" }, extra: 1 },
        "x",
        [],
    ]) {
        const res = await reply({ documentName: name, threadId, userId: OWNER, text: "hi", metadata });
        assert.equal(res.status, 400, JSON.stringify(metadata));
    }
    assert.equal(reload(name).getMap("threads").get(threadId).get("comments").length, 2, "nothing was written");
});

test("resolve sets exactly the fields the editor's resolveThread sets", async () => {
    const a = await noteWithThread();
    const res = await resolve({ documentName: a.name, threadId: a.threadId, userId: AUTHOR, mayResolveAny: false });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, resolved: true, alreadyResolved: false, resolvedBy: AUTHOR });

    const mine = reload(a.name).getMap("threads").get(a.threadId);
    // What the real store writes when it resolves a thread, on a fresh document.
    const fresh = blocksToYDoc(editor, [{ type: "paragraph", content: "x" }], FRAGMENT);
    const t = await storeFor(fresh, AUTHOR).createThread({ initialComment: { body: composerBody("q") } });
    await storeFor(fresh, AUTHOR).resolveThread({ threadId: t.id });
    const real = fresh.getMap("threads").get(t.id);

    assert.deepEqual(shape(mine), shape(real));
    assert.equal(mine.get("resolved"), true);
    assert.equal(mine.get("resolvedBy"), AUTHOR);
    assert.equal(typeof mine.get("resolvedUpdatedAt"), "number");
    assert.ok(Math.abs(mine.get("resolvedUpdatedAt") - Date.now()) < 60_000);
    assert.equal(mine.get("updatedAt"), mine.get("createdAt"), "like the editor, resolving does not touch updatedAt");
    const store = storeFor(reload(a.name), OTHER);
    assert.equal(store.getThread(a.threadId).resolved, true);
});

test("who may resolve: the thread's author, or anyone the api says is the owner; nobody else", async () => {
    const stranger = await noteWithThread();
    const refused = await resolve({ documentName: stranger.name, threadId: stranger.threadId, userId: OTHER, mayResolveAny: false });
    assert.equal(refused.status, 403);
    assert.match((await refused.json()).error, /author or the note's owner/);
    assert.equal(reload(stranger.name).getMap("threads").get(stranger.threadId).get("resolved"), false);

    const owner = await resolve({ documentName: stranger.name, threadId: stranger.threadId, userId: OWNER, mayResolveAny: true });
    assert.equal(owner.status, 200);
    assert.equal(reload(stranger.name).getMap("threads").get(stranger.threadId).get("resolvedBy"), OWNER);

    const own = await noteWithThread();
    assert.equal((await resolve({ documentName: own.name, threadId: own.threadId, userId: AUTHOR, mayResolveAny: false })).status, 200);
});

test("the author is the first comment's author, even when that comment was soft-deleted; a later replier is not the author", async () => {
    const { name, threadId } = await noteWithThread();
    await reply({ documentName: name, threadId, userId: OTHER, text: "me too" });
    const doc = reload(name);
    await storeFor(doc, AUTHOR).deleteComment({ threadId, commentId: doc.getMap("threads").get(threadId).get("comments").get(0).get("id"), softDelete: true });
    stored.set(name, Y.encodeStateAsUpdate(doc));

    const replier = await resolve({ documentName: name, threadId, userId: OTHER, mayResolveAny: false });
    assert.equal(replier.status, 403, "replying does not make you the author");
    const author = await resolve({ documentName: name, threadId, userId: AUTHOR, mayResolveAny: false });
    assert.equal(author.status, 200, "the author keeps it after deleting their comment");
});

test("resolving twice is a no-op: who and when stay as they were", async () => {
    const { name, threadId } = await noteWithThread();
    await resolve({ documentName: name, threadId, userId: AUTHOR, mayResolveAny: false });
    const first = reload(name).getMap("threads").get(threadId);
    const at = first.get("resolvedUpdatedAt");
    await new Promise((r) => setTimeout(r, 5));

    const again = await resolve({ documentName: name, threadId, userId: OWNER, mayResolveAny: true });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { ok: true, resolved: true, alreadyResolved: true, resolvedBy: AUTHOR });
    const after = reload(name).getMap("threads").get(threadId);
    assert.equal(after.get("resolvedUpdatedAt"), at);
    assert.equal(after.get("resolvedBy"), AUTHOR);
    // Even a caller who could not resolve it is told it is already resolved, not refused: nothing to guard.
    const lateStranger = await resolve({ documentName: name, threadId, userId: OTHER, mayResolveAny: false });
    assert.equal(lateStranger.status, 200);
});

test("a reply to a resolved thread is written and says the thread is still resolved", async () => {
    const { name, threadId } = await noteWithThread();
    await resolve({ documentName: name, threadId, userId: AUTHOR, mayResolveAny: false });
    const res = await reply({ documentName: name, threadId, userId: OTHER, text: "one more thing" });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.threadResolved, true);
    assert.equal(out.commentCount, 2);
});

test("an unknown, hard-deleted, soft-deleted or non-thread id is 'thread not found'; nothing is written", async () => {
    const { name, threadId } = await noteWithThread();
    const doc = reload(name);
    // a soft-deleted thread, and a map entry that is not a thread at all
    const gone = await storeFor(doc, AUTHOR).createThread({ initialComment: { body: composerBody("bye") } });
    doc.getMap("threads").get(gone.id).set("deletedAt", Date.now());
    doc.getMap("threads").set("not-a-thread", "just a string");
    stored.set(name, Y.encodeStateAsUpdate(doc));
    const before = Buffer.from(stored.get(name));

    for (const id of ["missing", gone.id, "not-a-thread", "__proto__"]) {
        const r = await reply({ documentName: name, threadId: id, userId: OWNER, text: "hi" });
        assert.equal(r.status, 404, id);
        assert.match((await r.json()).error, /thread not found/);
        const s = await resolve({ documentName: name, threadId: id, userId: OWNER, mayResolveAny: true });
        assert.equal(s.status, 404, id);
    }
    assert.deepEqual(Buffer.from(stored.get(name)), before, "the stored document did not change");
});

test("a note nobody has opened has no thread to write to, and writing creates no document", async () => {
    const before = stored.size;
    const r = await reply({ documentName: "chat-note:98765", threadId: "abc", userId: OWNER, text: "hi" });
    assert.equal(r.status, 404);
    const s = await resolve({ documentName: "chat-note:98765", threadId: "abc", userId: OWNER, mayResolveAny: true });
    assert.equal(s.status, 404);
    assert.equal(stored.size, before, "no row was stored");
    assert.equal(server.documents.has("chat-note:98765"), false, "no document was loaded");
});

test("refuses a user token, no token, the wrong secret, and a disabled endpoint", async () => {
    const { name, threadId } = await noteWithThread();
    const body = { documentName: name, threadId, userId: OWNER, text: "hi", mayResolveAny: true };
    const user = jwt.sign({ user_id: "u" }, SECRET, { expiresIn: 60 });
    const other = jwt.sign({ aud: INTERNAL_AUDIENCE }, "another-secret", { expiresIn: 60 });
    for (const send of [reply, resolve]) {
        assert.equal((await send(body, user)).status, 401);
        assert.equal((await send(body, null)).status, 401);
        assert.equal((await send(body, other)).status, 401);
    }
    assert.equal(reload(name).getMap("threads").get(threadId).get("comments").length, 1);
    assert.equal(reload(name).getMap("threads").get(threadId).get("resolved"), false);

    for (const handler of [handleReplyThread, handleResolveThread]) {
        const { status } = await handler({
            request: { method: "POST", headers: { authorization: `Bearer ${token()}` }, on() {} },
            instance: server,
            loadState,
            secret: "",
            logger: quiet,
        });
        assert.equal(status, 503);
    }
    for (const path of [REPLY_THREAD_PATH, RESOLVE_THREAD_PATH]) {
        const get = await fetch(`${baseUrl}${path}`, { method: "GET", headers: { Authorization: `Bearer ${token()}` } });
        assert.equal(get.status, 405);
    }
});

test("only note documents, a well-formed thread id, user id and flag", async () => {
    const { name, threadId } = await noteWithThread();
    const good = { documentName: name, threadId, userId: OWNER, text: "hi", mayResolveAny: true };
    for (const bad of [
        { documentName: "task-body:0" },
        { documentName: "my-note:0" },
        { documentName: "other:1" },
        { documentName: 7 },
        { threadId: "has space" },
        { threadId: "x".repeat(65) },
        { threadId: 5 },
        { userId: "not-a-uuid" },
        { userId: undefined },
        { userId: "genos-api" },
    ]) {
        assert.equal((await reply({ ...good, ...bad })).status, 400, JSON.stringify(bad));
        assert.equal((await resolve({ ...good, ...bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await reply({ ...good, text: "" })).status, 400);
    assert.equal((await reply({ ...good, text: undefined })).status, 400);
    for (const mayResolveAny of ["true", 1, null, undefined]) {
        assert.equal((await resolve({ ...good, mayResolveAny })).status, 400, String(mayResolveAny));
    }
});

test("an editor that has the note open receives the reply and the resolve live, and can answer", async () => {
    const { name, threadId } = await noteWithThread("chat-note");
    const doc = new Y.Doc();
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.address.port}`, WebSocketPolyfill: WebSocket });
    const provider = new HocuspocusProvider({ websocketProvider: socket, name, document: doc });
    const until = async (what, predicate) => {
        const deadline = Date.now() + 5000;
        while (!predicate()) {
            if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
            await new Promise((r) => setTimeout(r, 10));
        }
    };
    try {
        await until("sync", () => provider.isSynced);
        const store = storeFor(doc, AUTHOR);
        const seen = [];
        store.subscribe((threads) => seen.push(threads.get(threadId)?.comments.length));

        assert.equal((await reply({ documentName: name, threadId, userId: OWNER, text: "live reply" })).status, 200);
        await until("the reply to reach the open editor", () => store.getThread(threadId).comments.length === 2);
        assert.equal(store.getThread(threadId).comments[1].userId, OWNER);
        assert.ok(seen.includes(2), "the editor's thread subscription fired");

        assert.equal((await resolve({ documentName: name, threadId, userId: OWNER, mayResolveAny: true })).status, 200);
        await until("the resolve to reach the open editor", () => store.getThread(threadId).resolved === true);
        assert.equal(store.getThread(threadId).resolvedBy, OWNER);

        // ...and the editor answers, then re-opens the thread, which the server then sees.
        await store.addComment({ threadId, comment: { body: composerBody("thanks") } });
        await store.unresolveThread({ threadId });
        await until("the server to store the editor's change", () => {
            const t = reload(name).getMap("threads").get(threadId);
            return t.get("comments").length === 3 && t.get("resolved") === false;
        });
    } finally {
        provider.destroy();
        socket.destroy();
    }
});

test("a task body's thread can be replied to and resolved, as a note's can (MIP-1863)", async () => {
    const { name, threadId } = await noteWithThread("task-body");
    const replied = await reply({ documentName: name, threadId, userId: OWNER, text: "from the api on a task" });
    assert.equal(replied.status, 200);
    assert.equal((await replied.json()).commentCount, 2);

    const resolved = await resolve({ documentName: name, threadId, userId: AUTHOR, mayResolveAny: false });
    assert.equal(resolved.status, 200);
    assert.equal((await resolved.json()).resolved, true);

    // The editor's own store reads the same thread back: a task editor that has the body open sees it.
    const store = storeFor(reload(name), OTHER);
    assert.equal(store.getThread(threadId).resolved, true);
    assert.equal(store.getThread(threadId).comments.length, 2);
});

// An entry of a thread's comment list that is not a comment (MIP-3739): what a browser can write there.
// The editor's store reads every entry as a comment, so a reply or a resolve used to fail on it.
const BROKEN = [
    ["null", () => null],
    ["a string", () => "not a comment"],
    ["a plain object", () => ({ id: "p", userId: AUTHOR })],
    ["a map with no reactions", () => new Y.Map([["id", "m"]])],
    [
        "a map with a broken reaction",
        () => new Y.Map([["id", "r"], ["reactionsByUser", new Y.Map([["x", null]])]]),
    ],
];

const noteWithBrokenThread = async (entry, at) => {
    const note = await noteWithThread();
    const doc = reload(note.name);
    const comments = doc.getMap("threads").get(note.threadId).get("comments");
    comments.insert(at ?? comments.length, [entry()]);
    stored.set(note.name, Y.encodeStateAsUpdate(doc));
    return note;
};

for (const [what, entry] of BROKEN) {
    for (const at of [0, undefined]) {
        const where = at === 0 ? "first" : "last";
        test(`a thread with ${what} as its ${where} entry takes a reply and is resolved; the entry stays`, async () => {
            const { name, threadId } = await noteWithBrokenThread(entry, at);
            const before = reload(name).getMap("threads").get(threadId).get("comments").toJSON();

            const replied = await reply({ documentName: name, threadId, userId: OWNER, text: "Six months." });
            assert.equal(replied.status, 200);
            const out = await replied.json();
            assert.equal(out.commentCount, 2);

            const done = await resolve({ documentName: name, threadId, userId: AUTHOR, mayResolveAny: false });
            assert.equal(done.status, 200);
            assert.equal((await done.json()).resolved, true);

            const yThread = reload(name).getMap("threads").get(threadId);
            const after = yThread.get("comments").toJSON();
            assert.deepEqual(after.slice(0, before.length), before);
            assert.equal(after.length, before.length + 1);
            assert.equal(yThread.get("comments").get(after.length - 1).get("id"), out.commentId);
            assert.equal(yThread.get("resolvedBy"), AUTHOR);
        });
    }
}

test("a thread whose comment list is not a list is not there for a reply", async () => {
    const { name, threadId } = await noteWithThread();
    const doc = reload(name);
    doc.getMap("threads").get(threadId).set("comments", "gone");
    stored.set(name, Y.encodeStateAsUpdate(doc));

    const res = await reply({ documentName: name, threadId, userId: OWNER, text: "Hello." });
    assert.equal(res.status, 404);
    const done = await resolve({ documentName: name, threadId, userId: OWNER, mayResolveAny: true });
    assert.equal(done.status, 200);
});
