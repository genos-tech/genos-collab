// Tests for the comment read (MIP-1064). A REAL Hocuspocus with an in-memory
// Database, and threads built the way the editor builds them: BlockNote's own
// YjsThreadStore for the thread, its `comment` mark for the anchor.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc, YjsThreadStore } from "@blocknote/core/yjs";
import { CommentsExtension, DefaultThreadStoreAuth } from "@blocknote/core/comments";
import { yXmlFragmentToProseMirrorRootNode, updateYFragment } from "y-prosemirror";
import { Transform } from "prosemirror-transform";
import jwt from "jsonwebtoken";
import * as Y from "yjs";
import { INTERNAL_AUDIENCE } from "./bodyReplace.js";
import { READ_THREADS_PATH, handleReadThreads, readThreads } from "./threadsRead.js";

const SECRET = "test-collab-internal-secret";
const FRAGMENT = "document-store";
const quiet = { info() {}, warn() {}, error() {} };
const seedStore = new YjsThreadStore("seed", new Y.Doc().getMap("threads"), new DefaultThreadStoreAuth("seed", "editor"));
const editor = BlockNoteEditor.create({ extensions: [CommentsExtension({ threadStore: seedStore, resolveUsers: async () => [] })] });

const stored = new Map();
let server;
let baseUrl;
let loads = 0;

const loadState = async (name) => {
    loads += 1;
    return stored.get(name) ?? null;
};

before(async () => {
    server = new Hocuspocus({
        port: 0,
        quiet: true,
        async onRequest({ request, response, instance }) {
            if ((request.url || "").split("?")[0] !== READ_THREADS_PATH) return;
            const { status, body } = await handleReadThreads({ request, instance, loadState, secret: SECRET, logger: quiet });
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
const post = (body, tok = token()) =>
    fetch(`${baseUrl}${READ_THREADS_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
        body: JSON.stringify(body),
    });

const newDoc = (paragraphs) =>
    blocksToYDoc(editor, paragraphs.map((content) => ({ type: "paragraph", content })), FRAGMENT);

const markWords = (doc, words, threadId) => {
    const fragment = doc.getXmlFragment(FRAGMENT);
    const tr = new Transform(yXmlFragmentToProseMirrorRootNode(fragment, editor.pmSchema));
    let from = -1;
    // By textblock, so a phrase that crosses styled runs is found whole.
    tr.doc.descendants((node, pos) => {
        if (from < 0 && node.isTextblock && node.textContent.includes(words)) {
            from = pos + 1 + node.textContent.indexOf(words);
        }
    });
    assert.ok(from >= 0, `"${words}" is in the document`);
    tr.addMark(from, from + words.length, editor.pmSchema.marks.comment.create({ threadId, orphan: false }));
    doc.transact(() => updateYFragment(doc, fragment, tr.doc, { mapping: new Map(), isOMark: new Map() }));
};

const commentOn = async (doc, userId, words, text) => {
    const store = new YjsThreadStore(userId, doc.getMap("threads"), new DefaultThreadStoreAuth(userId, "editor"));
    const thread = await store.createThread({ initialComment: { body: [{ type: "paragraph", content: text }] } });
    markWords(doc, words, thread.id);
    return { store, thread };
};

const persist = (name, doc) => stored.set(name, Y.encodeStateAsUpdate(doc));

test("a thread comes back with its anchor text, author, body and replies", async () => {
    const doc = newDoc(["Phase 1 ships first.", "Retention is 180 days."]);
    const { store, thread } = await commentOn(doc, "user-a", "Retention is 180 days", "why 180?");
    await store.addComment({ threadId: thread.id, comment: { body: [{ type: "paragraph", content: "audit" }] } });
    persist("task-note:101", doc);

    const res = await post({ documentName: "task-note:101" });
    assert.equal(res.status, 200);
    const { threads } = await res.json();
    assert.equal(threads.length, 1);
    const [t] = threads;
    assert.equal(t.id, thread.id);
    assert.equal(t.anchorText, "Retention is 180 days");
    assert.equal(t.resolved, false);
    assert.equal(t.comments.length, 2);
    assert.equal(t.comments[0].userId, "user-a");
    assert.deepEqual(t.comments[0].body, [{ type: "paragraph", content: "why 180?" }]);
    assert.deepEqual(t.comments[1].body, [{ type: "paragraph", content: "audit" }]);
    assert.match(t.comments[0].createdAt, /^\d{4}-\d\d-\d\dT/);
});

test("a resolved thread says who resolved it and when", async () => {
    const doc = newDoc(["Alpha beta gamma."]);
    const { store, thread } = await commentOn(doc, "user-a", "beta", "ok?");
    const resolver = new YjsThreadStore("user-b", doc.getMap("threads"), new DefaultThreadStoreAuth("user-b", "editor"));
    await resolver.resolveThread({ threadId: thread.id });
    void store;
    persist("my-note:5", doc);

    const { threads } = await (await post({ documentName: "my-note:5" })).json();
    assert.equal(threads[0].resolved, true);
    assert.equal(threads[0].resolvedBy, "user-b");
    assert.match(threads[0].resolvedAt, /^\d{4}-/);
});

test("a soft-deleted comment keeps its slot with no body; an all-deleted thread is left out", async () => {
    const doc = newDoc(["One two three.", "Four five six."]);
    const a = await commentOn(doc, "user-a", "two", "first");
    await a.store.addComment({ threadId: a.thread.id, comment: { body: [{ type: "paragraph", content: "second" }] } });
    const b = await commentOn(doc, "user-a", "five", "gone");
    const firstComment = doc.getMap("threads").get(a.thread.id).get("comments").get(0).get("id");
    await a.store.deleteComment({ threadId: a.thread.id, commentId: firstComment, softDelete: true });
    await b.store.deleteComment({
        threadId: b.thread.id,
        commentId: doc.getMap("threads").get(b.thread.id).get("comments").get(0).get("id"),
        softDelete: true,
    });
    persist("my-note:6", doc);

    const { threads } = await (await post({ documentName: "my-note:6" })).json();
    assert.deepEqual(threads.map((t) => t.id), [a.thread.id], "the thread with nothing left is not listed");
    assert.equal(threads[0].comments[0].deleted, true);
    assert.equal(threads[0].comments[0].body, null);
    assert.deepEqual(threads[0].comments[1].body, [{ type: "paragraph", content: "second" }]);
});

test("an entry that is no comment or no thread is left out, and everything else is returned", async () => {
    const doc = newDoc(["One two three.", "Four five six."]);
    const a = await commentOn(doc, "user-a", "two", "first");
    await new Promise((r) => setTimeout(r, 5));
    const b = await commentOn(doc, "user-b", "five", "other");
    const threads = doc.getMap("threads");
    threads.get(a.thread.id).get("comments").insert(0, [null, 7, "text", [1]]);
    threads.set("null", null);
    threads.set("number", 7);
    threads.set("text", "text");
    persist("my-note:8", doc);

    const res = await post({ documentName: "my-note:8" });
    assert.equal(res.status, 200);
    const { threads: read } = await res.json();
    assert.deepEqual(read.map((t) => t.id), [a.thread.id, b.thread.id]);
    assert.deepEqual(read[0].comments.map((c) => c.userId), ["user-a"]);
    assert.deepEqual(read[0].comments[0].body, [{ type: "paragraph", content: "first" }]);
    assert.equal(read[1].comments.length, 1);
});

test("threads are oldest first, and an anchor spanning styled runs reads as one phrase", async () => {
    const doc = newDoc([
        [{ type: "text", text: "Plain and ", styles: {} }, { type: "text", text: "bold", styles: { bold: true } }, { type: "text", text: " text.", styles: {} }],
    ]);
    const first = await commentOn(doc, "user-a", "Plain and bold text", "span");
    await new Promise((r) => setTimeout(r, 5));
    await commentOn(doc, "user-b", "text.", "later");
    persist("my-note:7", doc);

    const { threads } = await (await post({ documentName: "my-note:7" })).json();
    assert.equal(threads.length, 2);
    assert.equal(threads[0].id, first.thread.id);
    assert.equal(threads[0].anchorText, "Plain and bold text");
});

test("a long anchor is cut", () => {
    const doc = newDoc(["x".repeat(900)]);
    return commentOn(doc, "user-a", "x".repeat(900), "wall").then(() => {
        const [t] = readThreads(doc);
        assert.ok(t.anchorText.length <= 301);
        assert.ok(t.anchorText.endsWith("…"));
    });
});

test("a thread whose text was deleted has no anchor but is still returned", async () => {
    const doc = newDoc(["Keep this."]);
    const store = new YjsThreadStore("user-a", doc.getMap("threads"), new DefaultThreadStoreAuth("user-a", "editor"));
    await store.createThread({ initialComment: { body: [{ type: "paragraph", content: "orphan" }] } });
    const [t] = readThreads(doc);
    assert.equal(t.anchorText, null);
    assert.equal(t.comments.length, 1);
});

test("a note nobody has opened has no threads, and reading creates nothing", async () => {
    const before = stored.size;
    const res = await post({ documentName: "chat-note:999" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { threads: [] });
    assert.equal(stored.size, before, "no document was stored");
    assert.equal(server.documents.has("chat-note:999"), false, "no document was loaded");
});

test("a document that is open is read from memory, including changes not yet stored", async () => {
    const name = "task-note:202";
    persist(name, newDoc(["Live text here."]));
    const connection = await server.openDirectConnection(name, { userId: "x" });
    try {
        let threadId;
        await connection.transact(async (doc) => {
            const store = new YjsThreadStore("user-a", doc.getMap("threads"), new DefaultThreadStoreAuth("user-a", "editor"));
            const thread = await store.createThread({ initialComment: { body: [{ type: "paragraph", content: "fresh" }] } });
            threadId = thread.id;
            markWords(doc, "Live text", thread.id);
        });
        const before = loads;
        const { threads } = await (await post({ documentName: name })).json();
        assert.equal(threads[0].id, threadId);
        assert.equal(threads[0].anchorText, "Live text");
        assert.equal(loads, before, "served from the open document, not the table");
    } finally {
        await connection.disconnect();
    }
});

test("refuses a user token, a missing token, and the wrong secret", async () => {
    stored.set("my-note:1", Y.encodeStateAsUpdate(newDoc(["x"])));
    const user = jwt.sign({ user_id: "u" }, SECRET, { expiresIn: 60 });
    assert.equal((await post({ documentName: "my-note:1" }, user)).status, 401);
    assert.equal((await post({ documentName: "my-note:1" }, null)).status, 401);
    const other = jwt.sign({ aud: INTERNAL_AUDIENCE }, "another-secret", { expiresIn: 60 });
    assert.equal((await post({ documentName: "my-note:1" }, other)).status, 401);
});

test("no secret configured turns the endpoint off", async () => {
    let status;
    await handleReadThreads({
        request: { method: "POST", headers: { authorization: `Bearer ${token()}` }, on() {} },
        instance: server,
        loadState,
        secret: "",
        logger: quiet,
    }).then((r) => (status = r.status));
    assert.equal(status, 503);
});

test("only note and task-body documents can be read, and the body must be well-formed", async () => {
    for (const documentName of ["task-body:0", "my-note:0", "my-note:abc", "other:1", "my-note:1; DROP", 7, undefined]) {
        assert.equal((await post({ documentName })).status, 400, String(documentName));
    }
    const get = await fetch(`${baseUrl}${READ_THREADS_PATH}`, { method: "GET", headers: { Authorization: `Bearer ${token()}` } });
    assert.equal(get.status, 405);
});

const firstText = (doc) => {
    let found = null;
    const walk = (n) => {
        if (found) return;
        if (n instanceof Y.XmlText) found = n;
        else if (n.forEach) n.forEach(walk);
    };
    walk(doc.getXmlFragment(FRAGMENT));
    return found;
};

test("a deleted comment never returns a body, even if one is still in the doc", async () => {
    const doc = newDoc(["Some words here."]);
    const { store, thread } = await commentOn(doc, "user-a", "words", "first");
    await store.addComment({ threadId: thread.id, comment: { body: [{ type: "paragraph", content: "second" }] } });
    // deletedAt set with the body left in place, as a doc from another writer might hold it
    doc.getMap("threads").get(thread.id).get("comments").get(1).set("deletedAt", Date.now());
    const [t] = readThreads(doc);
    assert.equal(t.comments[1].deleted, true);
    assert.equal(t.comments[1].body, null);
    assert.deepEqual(t.comments[0].body, [{ type: "paragraph", content: "first" }]);
});

test("only a comment mark anchors a thread: another mark carrying a thread id is ignored", async () => {
    const doc = newDoc(["Marked text here."]);
    const store = new YjsThreadStore("user-a", doc.getMap("threads"), new DefaultThreadStoreAuth("user-a", "editor"));
    const thread = await store.createThread({ initialComment: { body: [{ type: "paragraph", content: "c" }] } });
    firstText(doc).format(0, 6, { highlight: { threadId: thread.id } });
    const [t] = readThreads(doc);
    assert.equal(t.anchorText, null);
});

// MIP-1759: a comment a server write stamped carries its reduced `via`; nothing else of its metadata.
const commentWithMetadata = async (doc, words, metadata, userId = "user-a") => {
    const store = new YjsThreadStore(userId, doc.getMap("threads"), new DefaultThreadStoreAuth(userId, "editor"));
    const thread = await store.createThread({ initialComment: { body: [{ type: "paragraph", content: "hi" }], metadata } });
    markWords(doc, words, thread.id);
    return { store, thread };
};

test("a comment written with a server `via` returns it, and a comment without one has no `via`", async () => {
    const doc = newDoc(["Alpha beta gamma."]);
    const { store, thread } = await commentWithMetadata(doc, "beta", { via: { kind: "oauth", app: "claude" } });
    await store.addComment({ threadId: thread.id, comment: { body: [{ type: "paragraph", content: "human" }] } });
    persist("task-note:301", doc);

    const { threads } = await (await post({ documentName: "task-note:301" })).json();
    assert.deepEqual(threads[0].comments[0].via, { kind: "oauth", app: "claude" });
    assert.equal("via" in threads[0].comments[1], false, "a person's comment has no via key");
});

test("a `via` that is not exactly the server's shape is not returned", async () => {
    const doc = newDoc(["One two three four five six."]);
    const cases = {
        two: { via: { kind: "api_key", key_name: "my-laptop-claude", key_prefix: "gnos_ab" } },
        three: { via: { kind: "github", app: "claude" } },
        four: { via: { kind: "oauth", app: "Not A Family!" } },
        five: { via: "oauth", extra: true },
        six: ["via"],
    };
    for (const [words, metadata] of Object.entries(cases)) await commentWithMetadata(doc, words, metadata);
    persist("task-note:302", doc);

    const { threads } = await (await post({ documentName: "task-note:302" })).json();
    assert.equal(threads.length, 5);
    for (const t of threads) assert.equal("via" in t.comments[0], false, JSON.stringify(t.comments[0]));
});

test("a deleted comment returns no `via`", async () => {
    const doc = newDoc(["Alpha beta gamma."]);
    const { store, thread } = await commentWithMetadata(doc, "beta", { via: { kind: "api_key" } });
    await store.addComment({ threadId: thread.id, comment: { body: [{ type: "paragraph", content: "keep" }] } });
    const first = doc.getMap("threads").get(thread.id).get("comments").get(0).get("id");
    await store.deleteComment({ threadId: thread.id, commentId: first, softDelete: true });
    persist("task-note:303", doc);

    const { threads } = await (await post({ documentName: "task-note:303" })).json();
    assert.equal(threads[0].comments[0].deleted, true);
    assert.equal("via" in threads[0].comments[0], false);
});

test("a task body's comment threads are read from its own document (MIP-1863)", async () => {
    const doc = newDoc(["Phase 1 ships first.", "Retention is 180 days."]);
    const { store, thread } = await commentOn(doc, "user-a", "Retention is 180 days", "why 180?");
    await store.addComment({ threadId: thread.id, comment: { body: [{ type: "paragraph", content: "audit" }] } });
    persist("task-body:55", doc);

    const res = await post({ documentName: "task-body:55" });
    assert.equal(res.status, 200);
    const { threads } = await res.json();
    assert.equal(threads.length, 1);
    assert.equal(threads[0].id, thread.id);
    assert.equal(threads[0].anchorText, "Retention is 180 days");
    assert.equal(threads[0].comments.length, 2);
    assert.equal(threads[0].comments[0].userId, "user-a");
    // A task nobody has opened has no doc and no threads: nothing is created.
    const none = await post({ documentName: "task-body:56" });
    assert.deepEqual(await none.json(), { threads: [] });
    assert.equal(stored.has("task-body:56"), false);
});
