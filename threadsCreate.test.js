// Tests for starting a comment thread on a passage (MIP-1644): create-thread.
// A REAL Hocuspocus with an in-memory Database, notes built with the editors' own schema (mentions,
// code, tables included). What is proved, and by what:
//   - the THREAD is what BlockNote's own YjsThreadStore writes (compared with a twin doc);
//   - the MARK is what the editor reads: the editors' ProseMirror schema, loaded from the written doc
//     by y-prosemirror, shows a `comment` mark for the thread on exactly the anchor text, and encoding
//     that document again with y-prosemirror gives the same attribute the endpoint wrote;
//   - NOTHING ELSE changed: the blocks read back before and after are equal;
//   - every refusal writes nothing (the doc's whole state is byte-identical);
//   - an editor that has the note open receives the thread and the mark live.
// It does not render a note in a browser: nothing here mounts BlockNote's UI.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc, YjsThreadStore } from "@blocknote/core/yjs";
import { DefaultThreadStoreAuth } from "@blocknote/core/comments";
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import jwt from "jsonwebtoken";
import * as Y from "yjs";
import { FRAGMENT_NAME, INTERNAL_AUDIENCE, createEditorSchema } from "./bodyReplace.js";
import { getReaderHolder, readDocBlocks } from "./blockEdit.js";
import { readThreads } from "./threadsRead.js";
import { CREATE_THREAD_PATH, commentMarkAttributes, createThread, handleCreateThread, seedIfEmpty } from "./threadsCreate.js";

const SECRET = "test-collab-internal-secret";
const quiet = { info() {}, warn() {}, error() {} };
const editor = BlockNoteEditor.create({ schema: createEditorSchema() });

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
            if (path !== CREATE_THREAD_PATH) return;
            const { status, body } = await handleCreateThread({ request, instance, loadState, secret: SECRET, logger: quiet });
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
const create = (body, tok = token()) =>
    fetch(`${baseUrl}${CREATE_THREAD_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
        body: JSON.stringify(body),
    });

const text = (t, styles = {}) => ({ type: "text", text: t, styles });
let counter = 0;
const noteWith = (blocks, prefix = "my-note") => {
    counter += 1;
    const name = `${prefix}:${700 + counter}`;
    stored.set(name, Y.encodeStateAsUpdate(blocksToYDoc(editor, blocks, FRAGMENT_NAME)));
    return name;
};
const reload = (name) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored.get(name));
    return doc;
};
const stateOf = (name) => Buffer.from(Y.encodeStateAsUpdate(reload(name))).toString("base64");

/** threadId -> the text the editors' schema sees that thread's `comment` mark on. */
const marksSeenByTheEditor = (doc) => {
    const { pmSchema } = getReaderHolder();
    const root = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(FRAGMENT_NAME), pmSchema);
    const seen = new Map();
    root.descendants((node) => {
        if (!node.isText) return;
        for (const mark of node.marks) {
            if (mark.type.name !== "comment") continue;
            seen.set(mark.attrs.threadId, (seen.get(mark.attrs.threadId) || "") + node.text);
        }
    });
    return seen;
};

const plain = (value) => JSON.parse(JSON.stringify(value));
const kind = (v) => (v instanceof Y.Map ? "map" : v instanceof Y.Array ? "array" : v === undefined ? "undefined" : typeof v);
const shape = (yMap) => Object.fromEntries([...yMap.keys()].sort().map((k) => [k, kind(yMap.get(k))]));

const BODY = [
    { id: "intro", type: "paragraph", content: "Retention is 180 days for every account." },
    {
        id: "mixed",
        type: "paragraph",
        content: [text("Result: "), text("0 wrong", { bold: true }), text(" in each of the two runs.")],
    },
    { id: "dup-a", type: "paragraph", content: "The audit needs six months." },
    { id: "dup-b", type: "bulletListItem", content: "The audit needs six months, per legal." },
    {
        id: "chip",
        type: "paragraph",
        content: [text("Ask "), { type: "mention", props: { userId: OWNER, userName: "Owen" } }, text(" about the plan.")],
    },
    { id: "code", type: "codeBlock", props: { language: "javascript" }, content: [text("const secretToken = 1;")] },
    { id: "last", type: "paragraph", content: "Closing paragraph." },
    {
        id: "parent",
        type: "bulletListItem",
        content: "Parent item",
        children: [{ id: "kid", type: "bulletListItem", content: "Child item text" }],
    },
];

const good = { userId: AUTHOR, text: "Why 180?", anchorText: "180 days" };

test("a new thread is the editor's own thread, with the editor's own mark on exactly the anchor", async () => {
    const name = noteWith(BODY);
    const before = readDocBlocks(reload(name));
    const res = await create({ documentName: name, ...good });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.equal(out.blockId, "intro");
    assert.equal(out.occurrence, 1);
    assert.equal(out.matches, 1);

    const doc = reload(name);
    // The thread: what the editor's real store writes for the same call, on a twin of the document.
    const yThread = doc.getMap("threads").get(out.threadId);
    const twin = blocksToYDoc(editor, BODY, FRAGMENT_NAME);
    const twinStore = new YjsThreadStore(AUTHOR, twin.getMap("threads"), new DefaultThreadStoreAuth(AUTHOR, "comment"));
    const real = await twinStore.createThread({ initialComment: { body: yThread.get("comments").get(0).get("body") } });
    const twinThread = twin.getMap("threads").get(real.id);
    assert.deepEqual(shape(yThread), shape(twinThread), "the thread map has the same keys");
    assert.deepEqual(shape(yThread.get("comments").get(0)), shape(twinThread.get("comments").get(0)));
    assert.equal(yThread.get("comments").get(0).get("userId"), AUTHOR);
    assert.equal(yThread.get("comments").get(0).get("id"), out.commentId);
    assert.equal(yThread.get("comments").get(0).get("body")[0].content[0].text, "Why 180?");
    assert.equal(yThread.get("resolved"), false);

    // The mark: the editor's schema sees it on exactly these characters, and nowhere else.
    const seen = marksSeenByTheEditor(doc);
    assert.deepEqual([...seen.entries()], [[out.threadId, "180 days"]]);
    // ...and `read-threads`, the api's own reader, reports the same anchor.
    const read = readThreads(doc).find((t) => t.id === out.threadId);
    assert.equal(read.anchorText, "180 days");

    // Nothing else moved: every block reads back as it did.
    assert.deepEqual(readDocBlocks(doc), before);
});

test("the mark is encoded exactly as the editor's sync plugin encodes it", async () => {
    const name = noteWith(BODY);
    const out = await (await create({ documentName: name, ...good })).json();
    const written = reload(name);
    const attributesOf = (doc) => {
        const found = [];
        const walk = (node) => {
            if (node instanceof Y.XmlText) {
                for (const part of node.toDelta()) {
                    if (part.attributes && Object.keys(part.attributes).some((k) => k.startsWith("comment"))) found.push(part.attributes);
                }
            } else if (node instanceof Y.XmlElement || node instanceof Y.XmlFragment) node.forEach(walk);
        };
        walk(doc.getXmlFragment(FRAGMENT_NAME));
        return found;
    };
    // Re-encode what the editor would hold (the doc as ProseMirror) into a fresh Yjs doc.
    const { pmSchema } = getReaderHolder();
    const root = yXmlFragmentToProseMirrorRootNode(written.getXmlFragment(FRAGMENT_NAME), pmSchema);
    const again = new Y.Doc();
    updateYFragment(again, again.getXmlFragment(FRAGMENT_NAME), root, { mapping: new Map(), isOMark: new Map() });
    assert.deepEqual(plain(attributesOf(written)), plain(attributesOf(again)));
    // (ProseMirror hands attributes back as null-prototype objects; the key and the content are what matter.)
    assert.deepEqual(plain(attributesOf(written)), plain([commentMarkAttributes(out.threadId)]));
    const [key] = Object.keys(attributesOf(written)[0]);
    assert.match(key, /^comment--[a-zA-Z0-9+/=]{8}$/, "an overlapping mark is keyed with its hash");
});

test("an editor store carries on with the new thread: reply, resolve, un-resolve", async () => {
    const name = noteWith(BODY);
    const out = await (await create({ documentName: name, ...good })).json();
    const doc = reload(name);
    const store = new YjsThreadStore(OTHER, doc.getMap("threads"), new DefaultThreadStoreAuth(OTHER, "editor"));
    const thread = store.getThread(out.threadId);
    assert.equal(thread.comments.length, 1);
    assert.equal(thread.comments[0].userId, AUTHOR);
    await store.addComment({ threadId: out.threadId, comment: { body: thread.comments[0].body } });
    await store.resolveThread({ threadId: out.threadId });
    assert.equal(store.getThread(out.threadId).resolved, true);
    await store.unresolveThread({ threadId: out.threadId });
    assert.equal(store.getThread(out.threadId).resolved, false);
    assert.equal(store.getThread(out.threadId).comments.length, 2);
});

test("an anchor may run across a bold stretch and the plain text around it, and keeps the styling", async () => {
    const name = noteWith(BODY);
    const before = readDocBlocks(reload(name));
    const anchor = "Result: 0 wrong in each";
    const out = await (await create({ documentName: name, ...good, anchorText: anchor })).json();
    assert.equal(out.blockId, "mixed");
    const doc = reload(name);
    assert.equal(marksSeenByTheEditor(doc).get(out.threadId), anchor);
    assert.deepEqual(readDocBlocks(doc), before, "the bold stretch is still bold, the text unchanged");
});

test("the second of two identical passages in a block can be chosen by occurrence", async () => {
    const name = noteWith([{ id: "twice", type: "paragraph", content: "again and again and again" }]);
    const ambiguous = await create({ documentName: name, ...good, anchorText: "again" });
    assert.equal(ambiguous.status, 409);
    const two = await create({ documentName: name, ...good, anchorText: "again", occurrence: 2 });
    assert.equal(two.status, 200);
    const out = await two.json();
    assert.equal(out.occurrence, 2);
    assert.equal(out.matches, 3);
    // The second "again" starts at index 10, not the first (0) or the third (20).
    const doc = reload(name);
    const [run] = [...doc.getXmlFragment(FRAGMENT_NAME).toArray()[0].toArray()[0].toArray()[0].toArray()];
    let at = 0;
    const marked = [];
    for (const part of run.toDelta()) {
        if (Object.keys(part.attributes || {}).some((k) => k.startsWith("comment"))) marked.push([at, at + part.insert.length]);
        at += part.insert.length;
    }
    assert.deepEqual(marked, [[10, 15]]);
});

test("an anchor found more than once is refused, saying how often and where, and writes nothing", async () => {
    const name = noteWith(BODY);
    const before = stateOf(name);
    const res = await create({ documentName: name, ...good, anchorText: "The audit needs six months" });
    assert.equal(res.status, 409);
    const out = await res.json();
    assert.equal(out.code, "anchor_ambiguous");
    assert.equal(out.matches, 2);
    assert.deepEqual(out.blockIds, ["dup-a", "dup-b"]);
    assert.equal(stateOf(name), before, "not a byte of the doc changed");
});

test("blockId narrows the search to that block, and an unknown block is refused", async () => {
    const name = noteWith(BODY);
    const out = await (await create({ documentName: name, ...good, anchorText: "The audit needs six months", blockId: "dup-b" })).json();
    assert.equal(out.blockId, "dup-b");
    assert.equal(marksSeenByTheEditor(reload(name)).get(out.threadId), "The audit needs six months");

    const before = stateOf(name);
    const gone = await create({ documentName: name, ...good, blockId: "no-such-block" });
    assert.equal(gone.status, 404);
    assert.equal((await gone.json()).code, "block_not_found");
    // The text exists, but not in the block named.
    const elsewhere = await create({ documentName: name, ...good, anchorText: "Closing paragraph", blockId: "intro" });
    assert.equal(elsewhere.status, 404);
    assert.equal((await elsewhere.json()).code, "anchor_not_found");
    assert.equal(stateOf(name), before);
});

test("an occurrence past the last match is refused", async () => {
    const name = noteWith(BODY);
    const before = stateOf(name);
    const res = await create({ documentName: name, ...good, occurrence: 2 });
    assert.equal(res.status, 400);
    const out = await res.json();
    assert.equal(out.code, "occurrence_out_of_range");
    assert.equal(out.matches, 1);
    assert.equal(stateOf(name), before);
});

test("text that is not in the note, or is split by a chip, is not found and writes nothing", async () => {
    const name = noteWith(BODY);
    const before = stateOf(name);
    for (const anchorText of ["no such passage", "retention is 180 days", "Ask  about", "Ask Owen about", "days for"]) {
        const res = await create({ documentName: name, ...good, anchorText });
        const out = await res.json();
        if (anchorText === "days for") {
            // Present: contiguous plain text. The control that the others fail for the right reason.
            assert.equal(res.status, 200, JSON.stringify(out));
            continue;
        }
        assert.equal(res.status, 404, anchorText);
        assert.equal(out.code, "anchor_not_found", anchorText);
    }
    assert.notEqual(stateOf(name), before, "only the control wrote");
    assert.equal(readThreads(reload(name)).length, 1, "and only one thread exists");
});

test("text on either side of a chip is found on its own", async () => {
    const name = noteWith(BODY);
    const out = await (await create({ documentName: name, ...good, anchorText: "about the plan" })).json();
    assert.equal(out.blockId, "chip");
    assert.equal(marksSeenByTheEditor(reload(name)).get(out.threadId), "about the plan");
});

test("a code block cannot carry a comment: its text is not an anchor, and the refusal says why", async () => {
    const name = noteWith(BODY);
    const before = stateOf(name);
    const res = await create({ documentName: name, ...good, anchorText: "secretToken" });
    assert.equal(res.status, 404);
    const out = await res.json();
    assert.equal(out.code, "anchor_not_found");
    assert.equal(out.blockedBlocks, 1, "the refusal can tell the caller the text is in a block that takes no comment");
    assert.equal(stateOf(name), before);
});

test("text in a table cell can be commented", async () => {
    const name = noteWith([
        {
            id: "tbl",
            type: "table",
            content: { type: "tableContent", rows: [{ cells: [[text("quarter one")], [text("quarter two")]] }] },
        },
    ]);
    const out = await (await create({ documentName: name, ...good, anchorText: "quarter two" })).json();
    assert.equal(out.blockId, "tbl");
    assert.equal(marksSeenByTheEditor(reload(name)).get(out.threadId), "quarter two");
});

test("two threads on the same words each keep their own mark", async () => {
    const name = noteWith(BODY);
    const first = await (await create({ documentName: name, ...good })).json();
    const second = await (await create({ documentName: name, ...good, userId: OWNER, text: "Agreed, 180." })).json();
    assert.notEqual(first.threadId, second.threadId);
    const seen = marksSeenByTheEditor(reload(name));
    assert.equal(seen.get(first.threadId), "180 days");
    assert.equal(seen.get(second.threadId), "180 days");
});

test("how the comment arrived is kept on the first comment, reduced to what any reader may know", async () => {
    const name = noteWith(BODY);
    const out = await (await create({ documentName: name, ...good, metadata: { via: { kind: "oauth", app: "claude" } } })).json();
    const first = reload(name).getMap("threads").get(out.threadId).get("comments").get(0);
    assert.deepEqual(first.get("metadata"), { via: { kind: "oauth", app: "claude" } });
    for (const metadata of [{ via: { kind: "oauth", name: "Ken's key" } }, { other: 1 }, { via: { kind: "carrier-pigeon" } }]) {
        assert.equal((await create({ documentName: name, ...good, metadata })).status, 400, JSON.stringify(metadata));
    }
});

test("a note nobody opened has no document: refused, and none is created", async () => {
    const name = "my-note:99999";
    const res = await create({ documentName: name, ...good });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).code, "no_document");
    assert.equal(stored.has(name), false);
    assert.equal(server.documents.has(name), false);
});

test("malformed requests are 400 and write nothing", async () => {
    const name = noteWith(BODY);
    const before = stateOf(name);
    const cases = [
        { documentName: "task:5" },
        { documentName: "my-note:0" },
        { documentName: "task-body:0" },
        { userId: "not-a-user" },
        { text: "" },
        { text: undefined },
        { text: "x".repeat(8001) },
        { anchorText: "" },
        { anchorText: "   " },
        { anchorText: undefined },
        { anchorText: "x".repeat(501) },
        { blockId: "has space" },
        { blockId: 7 },
        { occurrence: 0 },
        { occurrence: 1.5 },
        { occurrence: "1" },
        { occurrence: 1001 },
    ];
    for (const patch of cases) {
        const res = await create({ documentName: name, ...good, ...patch });
        assert.equal(res.status, 400, JSON.stringify(patch).slice(0, 60));
    }
    assert.equal(stateOf(name), before);
});

test("the token and the method are checked like the other internal endpoints", async () => {
    const name = noteWith(BODY);
    assert.equal((await create({ documentName: name, ...good }, null)).status, 401);
    assert.equal((await create({ documentName: name, ...good }, jwt.sign({ aud: "someone-else" }, SECRET))).status, 401);
    assert.equal((await fetch(`${baseUrl}${CREATE_THREAD_PATH}`)).status, 405);
    const disabled = await handleCreateThread({ request: { method: "POST", headers: {}, on() {} }, instance: {}, loadState, secret: "", logger: quiet });
    assert.equal(disabled.status, 503);
});

test("an editor that has the note open receives the thread and its mark live", async () => {
    const name = noteWith(BODY, "chat-note");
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
        const store = new YjsThreadStore(OTHER, doc.getMap("threads"), new DefaultThreadStoreAuth(OTHER, "editor"));
        const out = await (await create({ documentName: name, ...good })).json();
        await until("the thread to reach the open editor", () => store.getThread(out.threadId) !== undefined);
        await until("the mark to reach the open editor", () => marksSeenByTheEditor(doc).get(out.threadId) === "180 days");
        assert.equal(store.getThread(out.threadId).comments[0].userId, AUTHOR);
        // ...and the editor can answer it, which the server then stores.
        await store.addComment({ threadId: out.threadId, comment: { body: store.getThread(out.threadId).comments[0].body } });
        await until("the server to store the editor's reply", () => reload(name).getMap("threads").get(out.threadId).get("comments").length === 2);
    } finally {
        provider.destroy();
        socket.destroy();
    }
});

test("text in a nested block belongs to that block, not to the one it sits under", async () => {
    const name = noteWith(BODY);
    const out = await (await create({ documentName: name, ...good, anchorText: "Child item" })).json();
    assert.equal(out.blockId, "kid");
    assert.equal(marksSeenByTheEditor(reload(name)).get(out.threadId), "Child item");
    // Narrowed to the parent, the child's text is not there.
    const before = stateOf(name);
    const res = await create({ documentName: name, ...good, anchorText: "Child item text", blockId: "parent" });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).code, "anchor_not_found");
    assert.equal(stateOf(name), before);
});

test("a thread whose mark could not be written is taken back: no comment on nothing", async () => {
    const doc = blocksToYDoc(editor, BODY, FRAGMENT_NAME);
    const before = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
    const real = Y.XmlText.prototype.format;
    Y.XmlText.prototype.format = function () {}; // the write silently does nothing
    try {
        assert.throws(
            () => createThread(doc, { userId: AUTHOR, body: [], metadata: undefined, anchorText: "180 days", blockId: null, occurrence: null }),
            /comment mark was not written/,
        );
    } finally {
        Y.XmlText.prototype.format = real;
    }
    assert.equal(doc.getMap("threads").size, 0, "the thread is gone, not left pointing at nothing");
    assert.deepEqual(readDocBlocks(doc), readDocBlocks(blocksToYDoc(editor, BODY, FRAGMENT_NAME)));
    assert.notEqual(Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"), before, "(a tombstone remains; the content does not)");
});

test("repeats are counted without overlapping, so 'aa' in 'aaaa' is two places, not three", async () => {
    const name = noteWith([{ id: "rep", type: "paragraph", content: "aaaa" }]);
    const res = await create({ documentName: name, ...good, anchorText: "aa" });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).matches, 2);
    const out = await (await create({ documentName: name, ...good, anchorText: "aa", occurrence: 2 })).json();
    assert.equal(marksSeenByTheEditor(reload(name)).get(out.threadId), "aa");
    const [run] = reload(name).getXmlFragment(FRAGMENT_NAME).toArray()[0].toArray()[0].toArray()[0].toArray();
    let at = 0;
    const marked = [];
    for (const part of run.toDelta()) {
        if (Object.keys(part.attributes || {}).some((k) => k.startsWith("comment"))) marked.push([at, at + part.insert.length]);
        at += part.insert.length;
    }
    assert.deepEqual(marked, [[2, 4]], "the second pair, characters 2-3");
});

// ---- a note nobody opened (MIP-1670) -----------------------------------------------------------------

// The stored body of a note nobody has opened: blocks as genos-api keeps them, ids included (it sends the ids it
// showed the caller, derived ones for a block the body stored without).
const SEED = [
    { id: "s-intro", type: "heading", props: { level: 2 }, content: [text("Findings")], children: [] },
    { id: "s-one", type: "paragraph", content: [text("The result held in every run.")], children: [] },
    { id: "s-list", type: "bulletListItem", content: [text("first item")], children: [{ id: "s-kid", type: "bulletListItem", content: [text("nested item")], children: [] }] },
    { id: "s-dup-a", type: "paragraph", content: [text("a repeated sentence")], children: [] },
    { id: "s-dup-b", type: "paragraph", content: [text("a repeated sentence")], children: [] },
];
let cold = 0;
const coldName = () => `my-note:${9000 + ++cold}`;
const seeded = (name, extra = {}) => create({ documentName: name, ...good, anchorText: "held in every run", seedBlocks: SEED, ...extra });
const nothingCreated = (name) => {
    assert.equal(stored.has(name), false, "no document row was written");
    assert.equal(server.documents.has(name), false, "no document is live");
};

test("a note nobody opened gets its document made from the stored body, with the thread and mark in one go", async () => {
    const name = coldName();
    const res = await seeded(name);
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.equal(out.seeded, true);
    assert.equal(out.blockId, "s-one", "the block keeps the id it was sent with");

    const doc = reload(name);
    const blocks = readDocBlocks(doc);
    assert.deepEqual(
        blocks.map((b) => b.id),
        ["s-intro", "s-one", "s-list", "s-dup-a", "s-dup-b"],
        "the ids genos-api showed the caller are the document's ids",
    );
    assert.equal(blocks[2].children[0].id, "s-kid");
    assert.equal(marksSeenByTheEditor(doc).get(out.threadId), "held in every run");
    assert.equal(readThreads(doc).length, 1);
});

test("the document made from a stored body reads back as that body", async () => {
    const name = coldName();
    await seeded(name);
    const blocks = readDocBlocks(reload(name));
    const plain = (b) => ({ type: b.type, text: JSON.stringify(b.content), kids: (b.children || []).length });
    const expected = readDocBlocks(blocksToYDoc(editor, SEED, FRAGMENT_NAME));
    assert.deepEqual(blocks.map(plain), expected.map(plain));
});

test("a person who opens the note afterwards finds the body once, not twice", async () => {
    const name = coldName();
    await seeded(name);
    const doc = new Y.Doc();
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.address.port}`, WebSocketPolyfill: WebSocket });
    const provider = new HocuspocusProvider({ websocketProvider: socket, name, document: doc });
    try {
        const deadline = Date.now() + 5000;
        while (!provider.isSynced) {
            if (Date.now() > deadline) throw new Error("timed out waiting for sync");
            await new Promise((r) => setTimeout(r, 10));
        }
        assert.deepEqual(readDocBlocks(doc).map((b) => b.id), ["s-intro", "s-one", "s-list", "s-dup-a", "s-dup-b"]);
    } finally {
        provider.destroy();
        socket.destroy();
    }
});

test("every refusal on a note nobody opened leaves NO document behind", async () => {
    const cases = [
        ["a passage that is not there", { anchorText: "no such passage" }, 404, "anchor_not_found"],
        ["a passage found twice", { anchorText: "a repeated sentence" }, 409, "anchor_ambiguous"],
        ["an unknown block", { blockId: "no-such-block" }, 404, "block_not_found"],
        ["an occurrence past the last", { occurrence: 3 }, 400, "occurrence_out_of_range"],
    ];
    for (const [label, extra, status, code] of cases) {
        const name = coldName();
        const res = await seeded(name, extra);
        assert.equal(res.status, status, label);
        assert.equal((await res.json()).code, code, label);
        nothingCreated(name);
    }
});

test("a stored body the editor's schema cannot hold is a 400 and creates nothing", async () => {
    const name = coldName();
    const res = await seeded(name, { seedBlocks: [{ id: "x", type: "noSuchBlockType", content: "x" }] });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, "seed_invalid");
    nothingCreated(name);
});

test("blockId narrows the search on a seeded document by the ids that were sent", async () => {
    const name = coldName();
    const out = await (await seeded(name, { anchorText: "a repeated sentence", blockId: "s-dup-b" })).json();
    assert.equal(out.blockId, "s-dup-b");
    assert.equal(marksSeenByTheEditor(reload(name)).get(out.threadId), "a repeated sentence");
});

test("without a body to make it from, a note nobody opened is still refused", async () => {
    for (const seedBlocks of [undefined, null, []]) {
        const name = coldName();
        const res = await create({ documentName: name, ...good, seedBlocks });
        assert.equal(res.status, 404);
        assert.equal((await res.json()).code, "no_document");
        nothingCreated(name);
    }
});

test("a document that already exists is never seeded again", async () => {
    const name = noteWith(BODY);
    const before = readDocBlocks(reload(name));
    const res = await create({ documentName: name, ...good, seedBlocks: SEED });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.seeded, false);
    assert.deepEqual(readDocBlocks(reload(name)), before, "the body in the document is untouched");
});

test("seeding only happens into an EMPTY document: one that already has content is left alone", () => {
    const empty = new Y.Doc();
    assert.equal(seedIfEmpty(empty, SEED), true);
    assert.equal(readDocBlocks(empty).length, 5);
    const once = readDocBlocks(empty);
    assert.equal(seedIfEmpty(empty, SEED), false, "a second seed would double the body");
    assert.deepEqual(readDocBlocks(empty), once);
});

test("malformed seedBlocks are 400 and create nothing", async () => {
    for (const seedBlocks of ["x", { a: 1 }, [1], [null], [[]], new Array(5001).fill({ type: "paragraph" })]) {
        const name = coldName();
        const res = await create({ documentName: name, ...good, seedBlocks });
        assert.equal(res.status, 400, JSON.stringify(seedBlocks).slice(0, 30));
        nothingCreated(name);
    }
});

test("a task body takes a comment the way a note does: same thread, same mark (MIP-1863)", async () => {
    const name = noteWith(BODY, "task-body");
    const res = await create({ documentName: name, ...good });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.equal(out.blockId, "intro");
    const doc = reload(name);
    assert.equal(doc.getMap("threads").size, 1);
    assert.ok(doc.getMap("threads").get(out.threadId));
});
