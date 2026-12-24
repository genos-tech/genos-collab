// Tests for delete-comment (MIP-3672). A REAL Hocuspocus with an in-memory Database, threads built with
// BlockNote's own YjsThreadStore, and a connected provider as the open editor. What the endpoint leaves
// is compared with what the editor's Delete button leaves on a copy of the same document.
//
// This proves the Yjs documents. It does not render a note in a browser.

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
import { CREATE_THREAD_PATH, handleCreateThread } from "./threadsCreate.js";
import { DELETE_COMMENT_PATH, handleDeleteComment } from "./threadsDelete.js";
import { readThreads } from "./threadsRead.js";

const SECRET = "test-collab-internal-secret";
const FRAGMENT = "document-store";
const quiet = { info() {}, warn() {}, error() {} };
const editor = BlockNoteEditor.create();

const AUTHOR = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";

const stored = new Map();
let storeFails = false;
let server;
let baseUrl;

const loadState = async (name) => stored.get(name) ?? null;

before(async () => {
    server = new Hocuspocus({
        port: 0,
        quiet: true,
        async onRequest({ request, response, instance }) {
            const path = (request.url || "").split("?")[0];
            const handler = { [DELETE_COMMENT_PATH]: handleDeleteComment, [CREATE_THREAD_PATH]: handleCreateThread }[path];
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
                    if (storeFails) throw new Error("no database");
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
const post = (path, body, tok = token()) =>
    fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
        body: JSON.stringify(body),
    });
const remove = async (documentName, commentId, userId = OTHER) => {
    const res = await post(DELETE_COMMENT_PATH, { documentName, commentId, userId });
    return [res.status, await res.json()];
};
const DELETED = [200, { ok: true, deleted: true }];
const NOT_THERE = [200, { ok: true, deleted: false }];

const storeFor = (doc, userId) =>
    new YjsThreadStore(userId, doc.getMap("threads"), new DefaultThreadStoreAuth(userId, "editor"));
const bodyOf = (text) => [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text, styles: {} }], children: [] }];

const reload = (name) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored.get(name));
    return doc;
};

let counter = 0;
// A stored document with two passages commented on: a question with two replies, and a second thread.
// The threads are started by `create-thread`, so their marks are on the text as in a real note.
const documentWithThreads = async (prefix = "task-note") => {
    counter += 1;
    const name = `${prefix}:${700 + counter}`;
    const blocks = [
        { type: "paragraph", content: "Retention is 180 days." },
        { type: "paragraph", content: "Backups run at night." },
    ];
    stored.set(name, Y.encodeStateAsUpdate(blocksToYDoc(editor, blocks, FRAGMENT)));
    const start = async (text, anchorText) => {
        const res = await post(CREATE_THREAD_PATH, { documentName: name, userId: AUTHOR, text, anchorText });
        assert.equal(res.status, 200);
        return res.json();
    };
    const first = await start("the question", "180 days");
    const second = await start("another thread", "at night");
    const doc = reload(name);
    const store = storeFor(doc, OTHER);
    const nasty = await store.addComment({ threadId: first.threadId, comment: { body: bodyOf("nasty words") } });
    const last = await store.addComment({ threadId: first.threadId, comment: { body: bodyOf("the last reply") } });
    await store.addReaction({ threadId: first.threadId, commentId: last.id, emoji: "👍" });
    stored.set(name, Y.encodeStateAsUpdate(doc));
    return { name, thread: first.threadId, question: first.commentId, nasty: nasty.id, last: last.id, second };
};

// Everything the document holds, times of change aside.
const contentOf = (doc) => {
    const threads = doc.getMap("threads").toJSON();
    for (const thread of Object.values(threads)) delete thread.updatedAt;
    return { text: doc.getXmlFragment(FRAGMENT).toString(), threads };
};
const holds = (name, text) => Buffer.from(stored.get(name)).includes(text);
const isLoaded = (name) => server.documents.has(name);

test("a reply in a thread is deleted from a document nobody has open, and nothing else changes", async () => {
    const d = await documentWithThreads();
    assert.equal(isLoaded(d.name), false);
    assert.equal(holds(d.name, "nasty words"), true);
    const before = contentOf(reload(d.name));

    assert.deepEqual(await remove(d.name, d.nasty), DELETED);

    const after = contentOf(reload(d.name));
    before.threads[d.thread].comments.splice(1, 1);
    assert.deepEqual(after, before);
    assert.deepEqual(after.threads[d.thread].comments.map((c) => c.id), [d.question, d.last]);
    assert.equal(holds(d.name, "nasty words"), false, "the words are not in the stored document either");
    assert.equal(isLoaded(d.name), false, "the document is not kept in memory");
});

test("it leaves what the editor's own Delete button leaves", async () => {
    for (const which of ["question", "nasty", "last"]) {
        const d = await documentWithThreads();
        const twin = reload(d.name);
        await storeFor(twin, OTHER).deleteComment({ threadId: d.thread, commentId: d[which] });
        assert.deepEqual(await remove(d.name, d[which], which === "question" ? AUTHOR : OTHER), DELETED, which);
        assert.deepEqual(contentOf(reload(d.name)), contentOf(twin), which);
    }
});

test("the only comment of a thread takes the thread with it, and the text and the other thread stay", async () => {
    const d = await documentWithThreads("my-note");
    const before = contentOf(reload(d.name));
    assert.deepEqual(await remove(d.name, d.second.commentId, AUTHOR), DELETED);
    const after = contentOf(reload(d.name));
    delete before.threads[d.second.threadId];
    assert.deepEqual(after, before);
    assert.match(after.text, /Backups run/);
});

test("people who have the document open see the comment go, and can carry on", async () => {
    const d = await documentWithThreads("task-body");
    const doc = new Y.Doc();
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.address.port}`, WebSocketPolyfill: WebSocket });
    const provider = new HocuspocusProvider({ websocketProvider: socket, name: d.name, document: doc });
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
        const ids = () => store.getThread(d.thread).comments.map((c) => c.id);
        // Written a moment ago, so only the live document has it: the endpoint must not work on the stored one.
        const fresh = await store.addComment({ threadId: d.thread, comment: { body: bodyOf("just typed") } });
        await until("the server to have it", () => server.documents.get(d.name).getMap("threads").get(d.thread).get("comments").length === 4);

        assert.deepEqual(await remove(d.name, d.nasty), DELETED);
        await until("the comment to go", () => ids().length === 3);
        assert.deepEqual(ids(), [d.question, d.last, fresh.id]);
        assert.deepEqual(await remove(d.name, fresh.id, AUTHOR), DELETED);
        await until("the new comment to go", () => ids().length === 2);

        await store.addComment({ threadId: d.thread, comment: { body: bodyOf("carrying on") } });
        await until("the server to have the answer", () => holds(d.name, "carrying on"));
        assert.equal(holds(d.name, "nasty words"), false);
        assert.equal(holds(d.name, "just typed"), false);
    } finally {
        provider.destroy();
        socket.destroy();
    }
});

test("an old copy of the document that comes back does not bring the comment back", async () => {
    const d = await documentWithThreads();
    const old = reload(d.name);
    assert.deepEqual(await remove(d.name, d.nasty), DELETED);
    // Offline meanwhile, and somebody edited the very comment there.
    await storeFor(old, OTHER).updateComment({ threadId: d.thread, commentId: d.nasty, comment: { body: bodyOf("nasty again") } });
    const merged = reload(d.name);
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(old));
    assert.deepEqual(readThreads(merged).find((t) => t.id === d.thread).comments.map((c) => c.id), [d.question, d.last]);
});

test("a comment that is gone, or was never there, is `deleted: false`, and nothing is written", async () => {
    const d = await documentWithThreads();
    assert.deepEqual(await remove(d.name, d.nasty), DELETED);
    const doc = reload(d.name);
    await storeFor(doc, AUTHOR).deleteComment({ threadId: d.thread, commentId: d.last, softDelete: true });
    stored.set(d.name, Y.encodeStateAsUpdate(doc));
    const before = contentOf(reload(d.name));
    // Twice, one whose slot is still there, a thread's id, and names that are not ids.
    for (const id of [d.nasty, d.last, d.thread, "missing", "__proto__"]) {
        assert.deepEqual(await remove(d.name, id), NOT_THERE, id);
    }
    assert.deepEqual(contentOf(reload(d.name)), before);
});

test("a document nobody ever opened is not created", async () => {
    const rows = stored.size;
    assert.deepEqual(await remove("chat-note:98765", "abc"), NOT_THERE);
    assert.equal(stored.size, rows);
    assert.equal(isLoaded("chat-note:98765"), false);
});

// Change a stored document the way any connected browser could.
const change = async (d, edit) => {
    const doc = reload(d.name);
    const threads = doc.getMap("threads");
    await edit(threads.get(d.thread), threads, doc);
    stored.set(d.name, Y.encodeStateAsUpdate(doc));
};
const commentIds = (name) =>
    Object.values(reload(name).getMap("threads").toJSON()).flatMap((t) => t.comments.map((c) => c?.id ?? null));

test("an id that belongs to somebody else's comment now deletes nothing", async () => {
    const d = await documentWithThreads();
    await change(d, (yThread) => {
        yThread.get("comments").get(1).set("id", "renamed");
        yThread.get("comments").get(0).set("id", d.nasty);
    });
    const before = contentOf(reload(d.name));
    for (const userId of [OTHER, null]) {
        const [status, body] = await remove(d.name, d.nasty, userId);
        assert.equal(status, 409);
        assert.match(body.error, /somebody else/);
    }
    assert.deepEqual(contentOf(reload(d.name)), before);
});

test("a second comment with the same id does not protect the first: the author's go, another's stays", async () => {
    const d = await documentWithThreads();
    await change(d, (yThread, threads) => {
        const copy = yThread.get("comments").get(1).clone();
        threads.get(d.second.threadId).get("comments").push([copy]);
        yThread.get("comments").push([yThread.get("comments").get(1).clone()]);
        threads.get(d.second.threadId).get("comments").get(0).set("id", d.nasty);
    });
    assert.equal(commentIds(d.name).filter((id) => id === d.nasty).length, 4);
    assert.deepEqual(await remove(d.name, d.nasty), DELETED);
    assert.deepEqual(commentIds(d.name).sort(), [d.question, d.last, d.nasty].sort());
    assert.equal(holds(d.name, "nasty words"), false);
    assert.equal(holds(d.name, "another thread"), true);
});

test("whatever a browser left in the thread, the comment is found and deleted", async () => {
    const edits = {
        "a thread id that is not text": (t) => t.set("id", 5),
        "a thread id that is another one": (t) => t.set("id", "other"),
        "a thread marked as deleted": (t) => t.set("deletedAt", 1),
        "a comment marked as deleted that still has its words": (t) => t.get("comments").get(1).set("deletedAt", 1),
        "a comment without its reactions": (t) => t.get("comments").get(1).delete("reactionsByUser"),
        "an earlier empty slot with the same id": (t) => {
            const slot = new Y.Map([["id", null], ["deletedAt", 1]]);
            t.get("comments").insert(0, [slot]);
            t.get("comments").get(0).set("id", t.get("comments").get(2).get("id"));
        },
        "entries that are no comments": (t) => t.get("comments").insert(0, [null, 7, "x"]),
        "entries that are no threads": (t, threads) => {
            threads.set("a", null);
            threads.set("b", "text");
            threads.set("c", { comments: "none" });
        },
        "another spelling of the author": (t) => t.get("comments").get(1).set("userId", `{${OTHER.toUpperCase()}}`),
    };
    for (const [what, edit] of Object.entries(edits)) {
        const d = await documentWithThreads();
        await change(d, edit);
        assert.deepEqual(await remove(d.name, d.nasty), DELETED, what);
        assert.equal(holds(d.name, "nasty words"), false, what);
        assert.equal(holds(d.name, "the last reply"), true, what);
    }
});

test("a thread in a form that cannot be changed is refused, not called deleted", async () => {
    const d = await documentWithThreads();
    await change(d, (t, threads) => threads.set("plain", { id: "plain", comments: [{ id: "p1", userId: OTHER, body: [] }] }));
    assert.equal((await remove(d.name, "p1"))[0], 409);
});

test("an unusual id, and an author that is not a user id", async () => {
    const d = await documentWithThreads();
    await change(d, (yThread) => {
        yThread.get("comments").get(1).set("id", "a:b \u0000c");
        yThread.get("comments").get(1).set("userId", "nobody");
    });
    assert.equal((await remove(d.name, "a:b \u0000c", OTHER))[0], 409);
    assert.deepEqual(await remove(d.name, "a:b \u0000c", null), DELETED);
    assert.equal(holds(d.name, "nasty words"), false);
});

test("not stored is not `deleted`", async () => {
    const d = await documentWithThreads();
    storeFails = true;
    try {
        const [status, body] = await remove(d.name, d.nasty);
        assert.deepEqual([status, body], [500, { error: "write failed" }]);
    } finally {
        storeFails = false;
    }
    // Asked again, the answer is about the stored document, not about a copy left in memory.
    const [status, body] = await remove(d.name, d.nasty);
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(holds(d.name, "nasty words"), false);
});

test("refuses a user token, no token, the wrong secret, other methods, and a missing secret", async () => {
    const d = await documentWithThreads();
    const body = { documentName: d.name, commentId: d.nasty, userId: OTHER };
    const bad = [
        null,
        jwt.sign({ user_id: "u" }, SECRET, { expiresIn: 60 }),
        jwt.sign({ aud: INTERNAL_AUDIENCE }, "another-secret", { expiresIn: 60 }),
        jwt.sign({ aud: INTERNAL_AUDIENCE }, SECRET, { expiresIn: -60 }),
    ];
    for (const tok of bad) assert.equal((await post(DELETE_COMMENT_PATH, body, tok)).status, 401);
    const get = await fetch(`${baseUrl}${DELETE_COMMENT_PATH}`, { headers: { Authorization: `Bearer ${token()}` } });
    assert.equal(get.status, 405);
    const off = await handleDeleteComment({
        request: { method: "POST", headers: { authorization: `Bearer ${token()}` }, on() {} },
        instance: server,
        loadState,
        secret: "",
        logger: quiet,
    });
    assert.equal(off.status, 503);
    assert.equal(holds(d.name, "nasty words"), true);
});

test("only a note's or a task's document, and an id", async () => {
    const d = await documentWithThreads();
    for (const documentName of ["task-body:0", "other:1", "my-note:1 ", `x${d.name}`, 7, null, undefined]) {
        assert.equal((await post(DELETE_COMMENT_PATH, { documentName, commentId: d.nasty, userId: OTHER })).status, 400, String(documentName));
    }
    for (const commentId of ["", "x".repeat(501), 5, null, undefined, [d.nasty], { id: d.nasty }]) {
        assert.equal((await post(DELETE_COMMENT_PATH, { documentName: d.name, commentId, userId: OTHER })).status, 400, String(commentId));
    }
    for (const userId of ["", "nobody", 5, undefined]) {
        assert.equal((await post(DELETE_COMMENT_PATH, { documentName: d.name, commentId: d.nasty, userId })).status, 400, String(userId));
    }
    assert.equal(holds(d.name, "nasty words"), true);
});
