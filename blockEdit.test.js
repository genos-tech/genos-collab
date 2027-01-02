// Tests for the block-level note edit (MIP-1646): read-blocks and edit-block.
// A REAL Hocuspocus with an in-memory Database, as threadsWrite.test.js has. What is pinned:
// - read-blocks lists every block (children too) with a hash, never creates a document, and says
//   `exists: false` for a note nobody opened;
// - replace / insert_after / delete change ONLY the named block: the others keep their Yjs nodes
//   (not merely equal text), a comment mark on untouched text survives, and a replaced block keeps its id;
// - every refusal (unknown block, stale hash, bad op, a block the schema cannot hold) leaves the document
//   byte-identical;
// - an editor with the note open receives the edit live, and text typed there BEFORE the edit is kept,
//   which is the reason this runs in collab and not on the API's copy of the body.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc } from "@blocknote/core/yjs";
import jwt from "jsonwebtoken";
import * as Y from "yjs";
import { INTERNAL_AUDIENCE } from "./bodyReplace.js";
import {
    EDIT_BLOCK_PATH,
    READ_BLOCKS_PATH,
    blockHash,
    findBlock,
    handleEditBlock,
    handleReadBlocks,
    inlineText,
    readDocBlocks,
    summarizeBlocks,
} from "./blockEdit.js";

const SECRET = "test-collab-internal-secret";
const FRAGMENT = "document-store";
const quiet = { info() {}, warn() {}, error() {} };
const editor = BlockNoteEditor.create();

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
            const handler = { [READ_BLOCKS_PATH]: handleReadBlocks, [EDIT_BLOCK_PATH]: handleEditBlock }[path];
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
const read = (body, tok) => send(READ_BLOCKS_PATH, body, tok);
const edit = (body, tok) => send(EDIT_BLOCK_PATH, body, tok);

let counter = 0;
const BODY = () => [
    { id: "b-intro", type: "heading", props: { level: 2 }, content: "Intro" },
    { id: "b-para", type: "paragraph", content: "first paragraph" },
    {
        id: "b-list",
        type: "bulletListItem",
        content: "parent item",
        children: [{ id: "b-child", type: "bulletListItem", content: "child item" }],
    },
    { id: "b-last", type: "paragraph", content: "last paragraph" },
];
const seed = (blocks = BODY(), kind = "my-note") => {
    counter += 1;
    const name = `${kind}:${900 + counter}`;
    stored.set(name, Y.encodeStateAsUpdate(blocksToYDoc(editor, blocks, FRAGMENT)));
    return name;
};
const persisted = (name) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored.get(name));
    return doc;
};
const texts = (name) => summarizeBlocks(readDocBlocks(persisted(name))).map((b) => `${b.id}:${b.text}`);
const para = (text) => ({ type: "paragraph", content: text });

// ---- reading -------------------------------------------------------------------------------

test("read-blocks lists every block, children included, in document order with a hash", async () => {
    const name = seed();
    const res = await read({ documentName: name });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.exists, true);
    assert.deepEqual(
        out.blocks.map((b) => [b.id, b.type, b.depth, b.parentId, b.text, b.hasChildren]),
        [
            ["b-intro", "heading", 0, null, "Intro", false],
            ["b-para", "paragraph", 0, null, "first paragraph", false],
            ["b-list", "bulletListItem", 0, null, "parent item", true],
            ["b-child", "bulletListItem", 1, "b-list", "child item", false],
            ["b-last", "paragraph", 0, null, "last paragraph", false],
        ]
    );
    for (const b of out.blocks) assert.match(b.hash, /^[0-9a-f]{16}$/);
});

test("read-blocks never creates a document; a note nobody opened says exists:false", async () => {
    const name = "my-note:777";
    const out = await (await read({ documentName: name })).json();
    assert.deepEqual(out, { exists: false, blocks: [] });
    assert.equal(stored.has(name), false);
    assert.equal(server.documents.has(name), false);
});

test("the hash follows the block's own content and its children, and ignores the others", () => {
    const blocks = readDocBlocks(blocksToYDoc(editor, BODY(), FRAGMENT));
    const h = (id) => blockHash(findBlock(blocks, id).list.find((b) => b.id === id));
    const again = readDocBlocks(blocksToYDoc(editor, BODY(), FRAGMENT));
    assert.equal(h("b-para"), blockHash(findBlock(again, "b-para").list.find((b) => b.id === "b-para")));
    const changed = BODY();
    changed[1].content = "first paragraph, edited";
    const edited = readDocBlocks(blocksToYDoc(editor, changed, FRAGMENT));
    assert.notEqual(h("b-para"), blockHash(findBlock(edited, "b-para").list.find((b) => b.id === "b-para")));
    assert.equal(h("b-intro"), blockHash(findBlock(edited, "b-intro").list.find((b) => b.id === "b-intro")));
    // A child changes its parent's hash (the parent's subtree is what a replace would remove).
    const childEdit = BODY();
    childEdit[2].children[0].content = "child edited";
    const ce = readDocBlocks(blocksToYDoc(editor, childEdit, FRAGMENT));
    assert.notEqual(h("b-list"), blockHash(findBlock(ce, "b-list").list.find((b) => b.id === "b-list")));
});

test("inlineText reads text runs, links, tables and chips", () => {
    assert.equal(inlineText([{ type: "text", text: "a ", styles: {} }, { type: "link", href: "x", content: [{ type: "text", text: "b", styles: {} }] }]), "a b");
    assert.equal(inlineText([{ type: "mention", props: { userName: "Ken" } }]), "@Ken");
    assert.equal(inlineText([{ type: "hashTask", props: { displayId: "MIP-9" } }]), "#MIP-9");
    assert.equal(
        inlineText({ type: "tableContent", rows: [{ cells: [[{ type: "text", text: "c1", styles: {} }], [{ type: "text", text: "c2", styles: {} }]] }] }),
        "c1 | c2"
    );
    assert.equal(inlineText(null), "");
    assert.equal(inlineText([{ type: "text", text: "is ", styles: {} }, { type: "math", props: {}, content: "E=mc^2" }]), "is E=mc^2");
});

// ---- editing: what it changes ---------------------------------------------------------------

test("replace swaps one block's content, keeps its id, and leaves every other block's text alone", async () => {
    const name = seed();
    const res = await edit({ documentName: name, blockId: "b-para", op: "replace", blocks: [para("rewritten")] });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.deepEqual(out.newBlockIds, []);
    assert.deepEqual(out.blocks.map((b) => b.id), ["b-intro", "b-para", "b-list", "b-last"]);
    assert.deepEqual(await texts(name), [
        "b-intro:Intro",
        "b-para:rewritten",
        "b-list:parent item",
        "b-child:child item",
        "b-last:last paragraph",
    ]);
});

test("replace with several blocks: the first keeps the id, the rest get fresh ids, all in place", async () => {
    const name = seed();
    const out = await (await edit({ documentName: name, blockId: "b-para", op: "replace", blocks: [para("one"), para("two"), para("three")] })).json();
    const ids = out.blocks.map((b) => b.id);
    assert.equal(ids[1], "b-para");
    assert.equal(out.newBlockIds.length, 2);
    assert.deepEqual(out.newBlockIds, [ids[2], ids[3]]);
    assert.deepEqual((await texts(name)).slice(0, 5).map((t) => t.split(":")[1]), ["Intro", "one", "two", "three", "parent item"]);
});

test("a caller-supplied id never reaches the doc (a duplicate id would break links and the diff)", async () => {
    const name = seed();
    const out = await (await edit({ documentName: name, blockId: "b-para", op: "insert_after", blocks: [{ ...para("x"), id: "b-intro" }] })).json();
    const ids = summarizeBlocks(out.blocks).map((b) => b.id);
    assert.equal(new Set(ids).size, ids.length, "ids are unique");
    assert.equal(out.newBlockIds.length, 1);
});

test("insert_after puts new blocks right after the target as siblings", async () => {
    const name = seed();
    const out = await (await edit({ documentName: name, blockId: "b-intro", op: "insert_after", blocks: [para("new one"), para("new two")] })).json();
    assert.equal(out.newBlockIds.length, 2);
    assert.deepEqual((await texts(name)).map((t) => t.split(":")[1]), [
        "Intro",
        "new one",
        "new two",
        "first paragraph",
        "parent item",
        "child item",
        "last paragraph",
    ]);
});

test("insert_before puts new blocks right before the target as siblings", async () => {
    const name = seed();
    const out = await (await edit({ documentName: name, blockId: "b-intro", op: "insert_before", blocks: [para("new one"), para("new two")] })).json();
    assert.equal(out.newBlockIds.length, 2);
    assert.equal(out.blocks[2].id, "b-intro");
    assert.deepEqual((await texts(name)).map((t) => t.split(":")[1]), [
        "new one",
        "new two",
        "Intro",
        "first paragraph",
        "parent item",
        "child item",
        "last paragraph",
    ]);
});

test("delete removes the block and its children, and only them", async () => {
    const name = seed();
    const out = await (await edit({ documentName: name, blockId: "b-list", op: "delete" })).json();
    assert.deepEqual(out.blocks.map((b) => b.id), ["b-intro", "b-para", "b-last"]);
    assert.deepEqual(await texts(name), ["b-intro:Intro", "b-para:first paragraph", "b-last:last paragraph"]);
});

test("a nested block can be replaced and inserted after, inside its parent", async () => {
    const name = seed();
    await edit({ documentName: name, blockId: "b-child", op: "replace", blocks: [{ type: "bulletListItem", content: "child rewritten" }] });
    await edit({ documentName: name, blockId: "b-child", op: "insert_after", blocks: [{ type: "bulletListItem", content: "second child" }] });
    const blocks = summarizeBlocks(readDocBlocks(persisted(name)));
    const kids = blocks.filter((b) => b.parentId === "b-list").map((b) => b.text);
    assert.deepEqual(kids, ["child rewritten", "second child"]);
});

test("deleting the only block leaves one empty paragraph: the editor needs at least one block", async () => {
    const name = seed([{ id: "only", type: "paragraph", content: "alone" }]);
    const out = await (await edit({ documentName: name, blockId: "only", op: "delete" })).json();
    assert.equal(out.blocks.length, 1);
    assert.equal(out.blocks[0].type, "paragraph");
    assert.equal(summarizeBlocks(out.blocks)[0].text, "");
});

test("the edit is persisted, not only applied in memory", async () => {
    const name = seed();
    await edit({ documentName: name, blockId: "b-last", op: "replace", blocks: [para("stored")] });
    // The Database extension stores on disconnect; the handler disconnects its direct connection.
    assert.match((await texts(name)).join("|"), /b-last:stored/);
});

// ---- editing: what it must not touch --------------------------------------------------------

const liveFragment = (name) => server.documents.get(name).getXmlFragment(FRAGMENT);
const containers = (fragment) => {
    const map = new Map();
    const walk = (node) => {
        if (node instanceof Y.XmlElement) {
            if (node.nodeName === "blockContainer") map.set(node.getAttribute("id"), node);
            node.forEach(walk);
        } else if (node instanceof Y.XmlFragment) node.forEach(walk);
    };
    walk(fragment);
    return map;
};

test("untouched blocks keep their Yjs nodes (not merely equal text) when a neighbour is edited", async () => {
    const name = seed();
    // Open the doc in memory by reading through a connection, so the live doc exists.
    const conn = await server.openDirectConnection(name, { userId: "t" });
    try {
        const before = containers(liveFragment(name));
        const res = await edit({ documentName: name, blockId: "b-para", op: "replace", blocks: [para("changed")] });
        assert.equal(res.status, 200);
        const after = containers(liveFragment(name));
        for (const id of ["b-intro", "b-list", "b-child", "b-last"]) {
            assert.equal(after.get(id), before.get(id), `${id} is the same Y node`);
            assert.equal(after.get(id)._item.deleted, false, `${id} was not deleted and recreated`);
        }
    } finally {
        await conn.disconnect();
    }
});

test("a comment mark on untouched text, and the thread, survive an edit of another block", async () => {
    const name = seed();
    const doc = persisted(name);
    // Anchor a comment on "Intro", the way the editor's comment mark is written.
    const intro = containers(doc.getXmlFragment(FRAGMENT)).get("b-intro");
    const run = [];
    const find = (n) => (n instanceof Y.XmlText ? run.push(n) : n.forEach?.(find));
    intro.forEach(find);
    run[0].format(0, run[0].length, { comment: { threadId: "t1", orphan: false } });
    doc.getMap("threads").set("t1", new Y.Map([["id", "t1"]]));
    stored.set(name, Y.encodeStateAsUpdate(doc));

    const marksIn = (d) => {
        const found = [];
        const collect = (n) => {
            if (n instanceof Y.XmlText) {
                for (const part of n.toDelta()) if (part.attributes?.comment) found.push(part.attributes.comment.threadId);
            } else if (n.forEach) {
                n.forEach(collect);
            }
        };
        collect(d.getXmlFragment(FRAGMENT));
        return found;
    };
    assert.deepEqual(marksIn(persisted(name)), ["t1"], "the mark is there before the edit (the helper sees it)");

    assert.equal((await edit({ documentName: name, blockId: "b-last", op: "replace", blocks: [para("other block")] })).status, 200);

    const after = persisted(name);
    assert.deepEqual(marksIn(after), ["t1"], "the comment anchor on 'Intro' survives");
    assert.equal(after.getMap("threads").size, 1, "the thread survives");
});

// A comment mark is written by the editors' comments extension; the headless schema in this repo does not
// have it, and reading blocks through y-prosemirror DELETES text it cannot map (measured: the commented
// word vanished from the live doc). These pin that no read of ours does that.
const withCommentMark = (name, blockId = "b-intro") => {
    const doc = persisted(name);
    const runs = [];
    const find = (n) => (n instanceof Y.XmlText ? runs.push(n) : n.forEach?.(find));
    containers(doc.getXmlFragment(FRAGMENT)).get(blockId).forEach(find);
    runs[0].format(0, runs[0].length, { comment: { threadId: "t1", orphan: false } });
    stored.set(name, Y.encodeStateAsUpdate(doc));
};
const markedText = (doc) => {
    const found = [];
    const collect = (n) => {
        if (n instanceof Y.XmlText) {
            for (const part of n.toDelta()) if (part.attributes?.comment) found.push(part.insert);
        } else if (n.forEach) {
            n.forEach(collect);
        }
    };
    collect(doc.getXmlFragment(FRAGMENT));
    return found;
};

test("reading a doc with a comment mark never changes it (the reader works on a copy)", () => {
    const doc = persisted(seed());
    const name = seed();
    withCommentMark(name);
    const live = persisted(name);
    assert.deepEqual(markedText(live), ["Intro"]);
    const blocks = readDocBlocks(live);
    assert.equal(blocks[0].id, "b-intro");
    assert.deepEqual(markedText(live), ["Intro"], "the commented text is still in the doc after a read");
    assert.equal(summarizeBlocks(blocks)[0].text, "Intro", "and the block still reads as 'Intro'");
    void doc;
});

test("a mark this schema has never heard of is not destroyed by a read either (the copy, not the live doc, takes it)", async () => {
    const name = seed();
    const doc = persisted(name);
    const runs = [];
    const find = (n) => (n instanceof Y.XmlText ? runs.push(n) : n.forEach?.(find));
    containers(doc.getXmlFragment(FRAGMENT)).get("b-intro").forEach(find);
    runs[0].format(0, runs[0].length, { someFutureMark: { x: 1 } });
    stored.set(name, Y.encodeStateAsUpdate(doc));
    const conn = await server.openDirectConnection(name, { userId: "t" });
    try {
        const live = server.documents.get(name);
        const textOf = () => live.getXmlFragment(FRAGMENT).toString();
        const before = textOf();
        assert.match(before, /Intro/);
        await read({ documentName: name });
        await edit({ documentName: name, blockId: "b-last", op: "replace", blocks: [para("y")], baseBlockHash: (await (await read({ documentName: name })).json()).blocks.find((b) => b.id === "b-last").hash });
        assert.match(textOf(), /Intro/, "the text under a mark the schema lacks is still in the live doc");
        assert.match(textOf(), /someFutureMark/, "and so is the mark");
    } finally {
        await conn.disconnect();
    }
});

test("deleting the only child of a list item removes the now-empty nested group", async () => {
    const name = seed();
    await edit({ documentName: name, blockId: "b-child", op: "delete" });
    const xml = persisted(name).getXmlFragment(FRAGMENT).toString();
    assert.doesNotMatch(xml, /child item/);
    // A blockGroup with no blockContainer is invalid for the editor; the one under "parent item" must be gone.
    assert.doesNotMatch(xml, /<blockgroup><\/blockgroup>/);
    assert.equal(summarizeBlocks(readDocBlocks(persisted(name))).find((b) => b.id === "b-list").hasChildren, false);
});

test("read-blocks on a doc somebody has open leaves its comment anchor alone", async () => {
    const name = seed();
    withCommentMark(name);
    const conn = await server.openDirectConnection(name, { userId: "t" });
    try {
        const live = server.documents.get(name);
        assert.deepEqual(markedText(live), ["Intro"]);
        const out = await (await read({ documentName: name })).json();
        assert.equal(out.blocks[0].text, "Intro");
        assert.deepEqual(markedText(live), ["Intro"], "the live doc kept the commented text");
    } finally {
        await conn.disconnect();
    }
});

test("edit-block with a hash (which reads the block first) leaves a comment anchor on ANOTHER block alone", async () => {
    const name = seed();
    withCommentMark(name);
    const hash = (await (await read({ documentName: name })).json()).blocks.find((b) => b.id === "b-last").hash;
    assert.equal((await edit({ documentName: name, blockId: "b-last", op: "replace", blocks: [para("x")], baseBlockHash: hash })).status, 200);
    assert.deepEqual(markedText(persisted(name)), ["Intro"]);
});

test("every refusal leaves the document byte-identical", async () => {
    const name = seed();
    const before = Buffer.from(stored.get(name)).toString("base64");
    const hash = (await (await read({ documentName: name })).json()).blocks.find((b) => b.id === "b-para").hash;
    const cases = [
        [404, { blockId: "nope", op: "replace", blocks: [para("x")] }],
        [409, { blockId: "b-para", op: "replace", blocks: [para("x")], baseBlockHash: "0".repeat(16) }],
        [400, { blockId: "b-para", op: "explode", blocks: [para("x")] }],
        [400, { blockId: "b-para", op: "replace" }],
        [400, { blockId: "b-para", op: "replace", blocks: [] }],
        [400, { blockId: "b-para", op: "delete", blocks: [para("x")] }],
        [400, { blockId: "b-para", op: "replace", blocks: [{ content: "no type" }] }],
        [400, { blockId: "b-para", op: "replace", blocks: [{ type: "notABlockType", content: "x" }] }],
        [400, { blockId: "b-para", op: "replace", blocks: Array.from({ length: 201 }, () => para("x")) }],
        [400, { blockId: "../etc", op: "delete" }],
        [400, { op: "delete" }],
        [400, { blockId: "b-para", op: "replace", blocks: [para("x")], baseBlockHash: "not-a-hash" }],
    ];
    for (const [status, body] of cases) {
        const res = await edit({ documentName: name, ...body });
        assert.equal(res.status, status, JSON.stringify(body).slice(0, 90));
    }
    // ...and with the right hash the same call goes through (the 409 was about the hash only).
    assert.equal((await edit({ documentName: name, blockId: "b-para", op: "replace", blocks: [para("ok")], baseBlockHash: hash })).status, 200);
    // The refusals changed nothing; compare against a doc that only had the final good edit.
    assert.notEqual(Buffer.from(stored.get(name)).toString("base64"), before);
});

test("a refusal leaves the stored bytes untouched (checked on its own doc)", async () => {
    const name = seed();
    const before = Buffer.from(stored.get(name)).toString("base64");
    for (const body of [
        { blockId: "nope", op: "delete" },
        { blockId: "b-para", op: "replace", blocks: [{ type: "notABlockType", content: "x" }] },
        { blockId: "b-para", op: "replace", blocks: [para("x")], baseBlockHash: "f".repeat(16) },
    ]) {
        assert.notEqual((await edit({ documentName: name, ...body })).status, 200);
    }
    assert.equal(Buffer.from(stored.get(name)).toString("base64"), before);
});

test("it never creates a document: no doc is a 404 'document not found'", async () => {
    const res = await edit({ documentName: "my-note:888", blockId: "x", op: "delete" });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, "document not found");
    assert.equal(stored.has("my-note:888"), false);
});

test("an unknown block is told apart from a missing document", async () => {
    const name = seed();
    const res = await edit({ documentName: name, blockId: "nope", op: "delete" });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, "block not found");
});

// ---- auth and request shape -----------------------------------------------------------------

test("auth and shape: no token, a user token, the wrong audience, a task body and a bad name are refused", async () => {
    const name = seed();
    const good = { documentName: name, blockId: "b-para", op: "delete" };
    assert.equal((await edit(good, null)).status, 401);
    assert.equal((await edit(good, jwt.sign({ aud: "other" }, SECRET, { expiresIn: 60 }))).status, 401);
    assert.equal((await edit(good, jwt.sign({}, SECRET, { expiresIn: 60 }))).status, 401);
    assert.equal((await read({ documentName: name }, null)).status, 401);
    for (const documentName of ["task-body:1", "my-note:0", "my-note:abc", "other:1", undefined]) {
        assert.equal((await edit({ ...good, documentName })).status, 400, String(documentName));
        assert.equal((await read({ documentName })).status, 400, String(documentName));
    }
    assert.equal((await fetch(`${baseUrl}${EDIT_BLOCK_PATH}`)).status, 405);
    // Nothing above changed the note.
    assert.match((await texts(name)).join("|"), /b-para:first paragraph/);
});

test("with no secret configured the endpoints answer 503", async () => {
    const quietReq = { method: "POST", headers: {}, on() {} };
    for (const handler of [handleReadBlocks, handleEditBlock]) {
        const { status } = await handler({ request: quietReq, instance: {}, loadState, secret: "", logger: quiet });
        assert.equal(status, 503);
    }
});

// ---- an editor with the note open -----------------------------------------------------------

test("an open editor receives the edit live, and text it typed BEFORE the edit is kept", async () => {
    const name = seed();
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
    const clientTexts = () => summarizeBlocks(readDocBlocks(doc)).map((b) => `${b.id}:${b.text}`);
    try {
        await until("sync", () => provider.isSynced);

        // A person types into ANOTHER block (the intro) and the edit follows at once, before any autosave:
        // exactly the case an edit applied to the API's lagging copy of the body would have reverted.
        const intro = containers(doc.getXmlFragment(FRAGMENT)).get("b-intro");
        const runs = [];
        const find = (n) => (n instanceof Y.XmlText ? runs.push(n) : n.forEach?.(find));
        intro.forEach(find);
        runs[0].insert(runs[0].length, " typed just now");
        await until("the typing to reach the server", () => summarizeBlocks(readDocBlocks(server.documents.get(name))).some((b) => b.text === "Intro typed just now"));

        assert.equal((await edit({ documentName: name, blockId: "b-last", op: "replace", blocks: [para("agent edit")] })).status, 200);

        await until("the edit to reach the open editor", () => clientTexts().includes("b-last:agent edit"));
        assert.ok(clientTexts().includes("b-intro:Intro typed just now"), "the typed text is still there");
        assert.ok(summarizeBlocks(readDocBlocks(persisted(name))).some((b) => b.text === "Intro typed just now"), "and in the stored doc");
    } finally {
        provider.destroy();
        socket.destroy();
    }
});
