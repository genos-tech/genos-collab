// Tests for the server-side body replace (MIP-694). Uses Node's built-in
// test runner (`npm test`) against a REAL Hocuspocus listening on a random
// port, with an in-memory Database extension standing in for Postgres —
// so the HTTP hook, the direct connection and the store hook are all the
// production code paths.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc, yDocToBlocks } from "@blocknote/core/yjs";
import jwt from "jsonwebtoken";
import * as Y from "yjs";
import { INTERNAL_AUDIENCE, REPLACE_BLOCKS_PATH, handleReplaceBlocks } from "./bodyReplace.js";

const SECRET = "test-collab-internal-secret";
const FRAGMENT = "document-store";
const DOC = "task-body:16";
const quiet = { info() {}, warn() {}, error() {} };
const editor = BlockNoteEditor.create();

// Persisted state, keyed by document name (the `yjs_documents` table).
const stored = new Map();
let server;
let baseUrl;

before(async () => {
    server = new Hocuspocus({
        port: 0,
        quiet: true,
        async onRequest({ request, response, instance }) {
            if ((request.url || "").split("?")[0] !== REPLACE_BLOCKS_PATH) return;
            const { status, body } = await handleReplaceBlocks({ request, instance, secret: SECRET, logger: quiet });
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

const internalToken = (claims = {}) => jwt.sign({ aud: INTERNAL_AUDIENCE, ...claims }, SECRET, { expiresIn: 60 });

const post = (body, token = internalToken()) =>
    fetch(`${baseUrl}${REPLACE_BLOCKS_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
    });

const RICH = [
    { type: "heading", props: { level: 2 }, content: "Summary" },
    { type: "paragraph", content: [{ type: "text", text: "now ", styles: {} }, { type: "text", text: "bold", styles: { bold: true } }] },
    { type: "codeBlock", props: { language: "python" }, content: "print(1)" },
    {
        type: "table",
        content: {
            type: "tableContent",
            rows: [{ cells: [[{ type: "text", text: "a", styles: {} }]] }, { cells: [[{ type: "text", text: "b", styles: {} }]] }],
        },
    },
];

// A doc as a browser left it: an old body plus a comment thread.
const seedStaleDoc = (name) => {
    const doc = blocksToYDoc(editor, [{ type: "paragraph", content: "old stale body" }], FRAGMENT);
    doc.getMap("threads").set("t1", new Y.Map([["id", "t1"]]));
    stored.set(name, Y.encodeStateAsUpdate(doc));
    return doc;
};

const persisted = (name) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored.get(name));
    return doc;
};

test("replaces a stale body in place, persists it, and keeps comment threads", async () => {
    const replica = seedStaleDoc(DOC);

    const res = await post({ documentName: DOC, blocks: RICH });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });

    const doc = persisted(DOC);
    const blocks = yDocToBlocks(editor, doc, FRAGMENT);
    assert.deepEqual(blocks.map((b) => b.type), ["heading", "paragraph", "codeBlock", "table"]);
    assert.equal(blocks[2].props.language, "python");
    assert.deepEqual(blocks[1].content[1].styles, { bold: true });
    assert.ok(!doc.getXmlFragment(FRAGMENT).toString().includes("old stale body"));
    assert.equal(doc.getMap("threads").size, 1, "threads live in the same doc and must survive");

    // A browser's IndexedDB replica from before the write converges on sync
    // rather than merging the old body back.
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(replica)));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(replica, Y.encodeStateVector(doc)));
    assert.deepEqual(yDocToBlocks(editor, replica, FRAGMENT).map((b) => b.type), ["heading", "paragraph", "codeBlock", "table"]);
});

// Every inline chip the frontend editors render, as genos-api writes them
// (MIP-708). Without the chip specs in the schema the first one threw
// "node type mention not found in schema" and the whole push 500'd.
const CHIPS = [
    { type: "mention", props: { userId: "c54505c5-d24a-4f1a-bf23-ddd135645b88", userName: "Ken" } },
    { type: "mentionGroup", props: { groupId: "4", groupName: "design", memberCount: "3" } },
    { type: "hashTask", props: { projectId: "5", taskId: "1577", displayId: "MIP-708", title: "Chips" } },
    // A compact task chip (MIP-739): `labelMode` must survive, or the chip
    // grows its title back after the agent writes the body.
    { type: "hashTask", props: { projectId: "5", taskId: "1608", displayId: "MIP-739", title: "Search", labelMode: "id" } },
    { type: "hashProject", props: { projectId: "5", projectName: "Genos-Alpha" } },
    {
        type: "hashNote",
        props: { noteKind: "task", noteId: "9", title: "Plan", projectId: "5", taskId: "1577", chatType: "", chatId: "", threadId: "0" },
    },
    { type: "hashChat", props: { chatId: "11111111-2222-3333-4444-555555555555", chatName: "eng" } },
    { type: "customEmoji", props: { name: "party", url: "https://example.com/p.png" } },
];

// The chip nodes in the persisted fragment, read off the raw Yjs XML: the
// test's own `editor` has the default schema, which can't decode them.
const chipNodes = (doc) => {
    const out = [];
    const walk = (node) => {
        if (node instanceof Y.XmlElement) {
            if (CHIPS.some((c) => c.type === node.nodeName)) out.push({ type: node.nodeName, props: node.getAttributes() });
            node.toArray().forEach(walk);
        }
    };
    doc.getXmlFragment(FRAGMENT).toArray().forEach(walk);
    return out;
};

test("@ mentions and # references are written with every prop (MIP-708)", async () => {
    seedStaleDoc("task-body:21");
    const content = CHIPS.flatMap((chip) => [chip, { type: "text", text: " ", styles: {} }]);
    const res = await post({ documentName: "task-body:21", blocks: [{ type: "paragraph", content }] });
    assert.equal(res.status, 200);
    // A prop the writer left out is stored at its schema default, as the
    // frontend editor would store it (a full task chip: labelMode "").
    const withDefaults = CHIPS.map((c) =>
        c.type === "hashTask" ? { ...c, props: { labelMode: "", ...c.props } } : c
    );
    assert.deepEqual(chipNodes(persisted("task-body:21")), withDefaults);
});

test("an empty body becomes one empty paragraph", async () => {
    seedStaleDoc("task-body:17");
    const res = await post({ documentName: "task-body:17", blocks: [] });
    assert.equal(res.status, 200);
    const blocks = yDocToBlocks(editor, persisted("task-body:17"), FRAGMENT);
    assert.deepEqual(blocks.map((b) => b.type), ["paragraph"]);
    assert.deepEqual(blocks[0].content, []);
});

test("creates the doc when the task was never opened", async () => {
    const res = await post({ documentName: "task-body:18", blocks: RICH });
    assert.equal(res.status, 200);
    assert.equal(yDocToBlocks(editor, persisted("task-body:18"), FRAGMENT)[0].type, "heading");
});

test("refuses a user access token (no internal audience)", async () => {
    seedStaleDoc("task-body:19");
    const before = stored.get("task-body:19");
    const userToken = jwt.sign({ user_id: "u1", token_type: "access" }, SECRET, { expiresIn: 60 });
    assert.equal((await post({ documentName: "task-body:19", blocks: RICH }, userToken)).status, 401);
    assert.equal(stored.get("task-body:19"), before, "nothing written");
});

test("refuses a missing token and a token signed with another secret", async () => {
    assert.equal((await post({ documentName: DOC, blocks: RICH }, null)).status, 401);
    const forged = jwt.sign({ aud: INTERNAL_AUDIENCE }, "not-the-secret");
    assert.equal((await post({ documentName: DOC, blocks: RICH }, forged)).status, 401);
});

test("no secret configured turns the endpoint off, whatever the token says", async () => {
    // MIP-621: an unset COLLAB_INTERNAL_SECRET must not become a secret of
    // "" that a token signed with "" would pass.
    for (const secret of ["", undefined]) {
        const request = { method: "POST", headers: { authorization: `Bearer ${jwt.sign({ aud: INTERNAL_AUDIENCE }, "x")}` } };
        const { status } = await handleReplaceBlocks({ request, instance: null, secret, logger: quiet });
        assert.equal(status, 503, String(secret));
    }
});

test("personal, task and chat note docs are written like task bodies (MIP-697, MIP-749)", async () => {
    for (const name of ["my-note:31", "task-note:32", "chat-note:33"]) {
        seedStaleDoc(name);
        const res = await post({ documentName: name, blocks: RICH });
        assert.equal(res.status, 200, name);
        const doc = persisted(name);
        assert.deepEqual(yDocToBlocks(editor, doc, FRAGMENT).map((b) => b.type), ["heading", "paragraph", "codeBlock", "table"]);
        assert.equal(doc.getMap("threads").size, 1, `${name}: comment threads must survive`);
    }
});

test("only task-body and note documents can be written", async () => {
    const refused = ["team-note:1", "task-body:abc", "task-body:0", "my-note:", "task-note:-1", "chat-note:0", "my-note:1:x", "", 5];
    for (const documentName of refused) {
        const res = await post({ documentName, blocks: RICH });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(documentName)}`);
    }
    assert.ok(!stored.has("team-note:1"));
});

test("rejects malformed bodies and non-POST methods", async () => {
    assert.equal((await post({ documentName: DOC, blocks: "nope" })).status, 400);
    const bad = await fetch(`${baseUrl}${REPLACE_BLOCKS_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${internalToken()}` },
        body: "{not json",
    });
    assert.equal(bad.status, 400);
    const get = await fetch(`${baseUrl}${REPLACE_BLOCKS_PATH}`, { headers: { Authorization: `Bearer ${internalToken()}` } });
    assert.equal(get.status, 405);
});

test("other HTTP paths keep Hocuspocus's default response", async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "OK");
});
