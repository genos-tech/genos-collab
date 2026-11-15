// Tests for the server-side body replace (MIP-694). Uses Node's built-in
// test runner (`npm test`) against a REAL Hocuspocus listening on a random
// port, with an in-memory Database extension standing in for Postgres —
// so the HTTP hook, the direct connection and the store hook are all the
// production code paths.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { BlockNoteEditor, defaultStyleSpecs } from "@blocknote/core";
import { blocksToYDoc, yDocToBlocks } from "@blocknote/core/yjs";
import jwt from "jsonwebtoken";
import * as Y from "yjs";
import {
    INTERNAL_AUDIENCE,
    REPLACE_BLOCKS_PATH,
    applyBlocksToDoc,
    getSchemaHolder,
    handleReplaceBlocks,
} from "./bodyReplace.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

// ---------------------------------------------------------------------------
// Bodies an EDITOR saved (note-version restore). Not only what genos-api's
// markdown converter writes: the editors' custom `alert` block and every chip
// have to convert, or the push throws and the live editor keeps the old text.
// ---------------------------------------------------------------------------

// The collab schema, as opposed to `editor` above (the default schema, which
// cannot encode an alert or a chip). Anything read back through it only proves
// the schema agrees with itself, so the alert tests also read the raw Yjs XML,
// which is what the browser editor reads.
const collabEditor = getSchemaHolder();

// Blocks written the way an editor saves them: explicit ids, every prop,
// `children`, `styles` on every text node. That shape is what `yDocToBlocks`
// returns, so a deepEqual of the two is a real round trip.
const text = (value, styles = {}) => ({ type: "text", text: value, styles });
const paragraph = (id, content = [], props = {}, children = []) => ({
    id,
    type: "paragraph",
    props: { backgroundColor: "default", textColor: "default", textAlignment: "left", ...props },
    content,
    children,
});
const alert = (id, content = [], props = {}, children = []) => ({
    id,
    type: "alert",
    props: { textAlignment: "left", textColor: "default", type: "warning", ...props },
    content,
    children,
});

// One of every inline chip, each with every prop the frontend declares.
const EDITOR_CHIPS = [
    { type: "mention", props: { userName: "Ken", userId: "c54505c5-d24a-4f1a-bf23-ddd135645b88" } },
    { type: "mentionGroup", props: { groupName: "design", groupId: "4", memberCount: "3" } },
    { type: "customEmoji", props: { name: "party", url: "https://example.com/p.png" } },
    {
        type: "hashTask",
        props: { projectId: "5", taskId: "1577", displayId: "MIP-708", title: "Chips", labelMode: "id" },
    },
    {
        type: "hashNote",
        props: {
            noteKind: "task",
            noteId: "9",
            title: "Plan",
            projectId: "5",
            taskId: "1577",
            chatType: "",
            chatId: "",
            threadId: "0",
        },
    },
    { type: "hashChat", props: { chatId: "11111111-2222-3333-4444-555555555555", chatName: "eng" } },
    { type: "hashProject", props: { projectId: "5", projectName: "Genos-Alpha" } },
];

// What a note holding every alert variant looks like when an editor saves it.
const EDITOR_BODY = [
    alert("al-warn", [text("Careful: ", { bold: true }), text("this drops the column")]),
    alert("al-err", [{ type: "mention", props: EDITOR_CHIPS[0].props }, text(" broke it", { italic: true })], {
        type: "error",
        textAlignment: "center",
        textColor: "red",
    }),
    alert(
        "al-info",
        [{ type: "link", href: "https://example.com/doc", content: [text("the doc")] }],
        { type: "info", textAlignment: "right" }
    ),
    alert("al-empty", [], { type: "success" }),
    alert("al-parent", [text("outer")], { type: "success" }, [
        paragraph("al-child-p", [text("a child paragraph")]),
        alert("al-child-al", [text("a nested alert")], { type: "info" }),
    ]),
    {
        id: "li-1",
        type: "bulletListItem",
        props: { backgroundColor: "default", textColor: "default", textAlignment: "left" },
        content: [text("a list item")],
        children: [alert("al-in-list", [text("an alert under a list item")], { type: "error" })],
    },
    paragraph(
        "p-chips",
        EDITOR_CHIPS.flatMap((chip) => [chip, text(" ")])
    ),
    {
        id: "h-1",
        type: "heading",
        props: {
            backgroundColor: "default",
            textColor: "default",
            textAlignment: "left",
            level: 2,
            isToggleable: false,
        },
        content: [text("Summary")],
        children: [],
    },
    { id: "code-1", type: "codeBlock", props: { language: "python" }, content: [text("print(1)")], children: [] },
    { id: "div-1", type: "divider", props: {}, children: [] },
];
const EDITOR_ALERT_ATTRS = [
    { textAlignment: "left", textColor: "default", type: "warning" },
    { textAlignment: "center", textColor: "red", type: "error" },
    { textAlignment: "right", textColor: "default", type: "info" },
    { textAlignment: "left", textColor: "default", type: "success" },
    { textAlignment: "left", textColor: "default", type: "success" },
    { textAlignment: "left", textColor: "default", type: "info" },
    { textAlignment: "left", textColor: "default", type: "error" },
];

// Elements of the given node names in the raw Yjs XML, in document order.
const rawElements = (doc, names) => {
    const out = [];
    const walk = (node) => {
        if (node instanceof Y.XmlElement) {
            if (names.includes(node.nodeName)) out.push({ type: node.nodeName, props: node.getAttributes() });
            node.toArray().forEach(walk);
        }
    };
    doc.getXmlFragment(FRAGMENT).toArray().forEach(walk);
    return out;
};
const rawAlertAttrs = (doc) => rawElements(doc, ["alert"]).map((e) => e.props);

// A doc as a browser left it, built with the collab schema so it can hold an
// alert: a body plus a comment thread.
const seedEditorDoc = (name, blocks) => {
    const doc = blocksToYDoc(collabEditor, blocks, FRAGMENT);
    doc.getMap("threads").set("t1", new Y.Map([["id", "t1"]]));
    stored.set(name, Y.encodeStateAsUpdate(doc));
    return doc;
};

// The blocks a doc holds, as the JSON genos-api stores (`yDocToBlocks` leaves
// `content: undefined` on chips and dividers, which JSON drops).
const readBlocks = (doc) => JSON.parse(JSON.stringify(yDocToBlocks(collabEditor, doc, FRAGMENT)));

const sameBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b));

test("the schema declares exactly the editors' blocks, chips and styles", () => {
    // A tripwire: adding a type here (or in the editors) has to be deliberate.
    // The editors' defaults minus audio / video, plus the `alert` block and the free
    // math and diagram blocks (MIP-1022).
    const { blockSchema, inlineContentSchema, styleSchema } = collabEditor.schema;
    assert.deepEqual(Object.keys(blockSchema).sort(), [
        "alert",
        "bulletListItem",
        "checkListItem",
        "codeBlock",
        "diagram",
        "divider",
        "file",
        "heading",
        "image",
        "mathBlock",
        "numberedListItem",
        "paragraph",
        "quote",
        "table",
        "toggleListItem",
    ]);
    assert.deepEqual(Object.keys(inlineContentSchema).sort(), [
        "customEmoji",
        "hashChat",
        "hashNote",
        "hashProject",
        "hashTask",
        "link",
        "math",
        "mention",
        "mentionGroup",
        "text",
    ]);
    // The editors register no custom style.
    assert.deepEqual(Object.keys(styleSchema).sort(), Object.keys(defaultStyleSpecs).sort());
    // The alert's props are the editor's: no more, no fewer.
    assert.deepEqual(blockSchema.alert.propSchema.type, {
        default: "warning",
        values: ["warning", "error", "info", "success"],
    });
    assert.deepEqual(Object.keys(blockSchema.alert.propSchema).sort(), ["textAlignment", "textColor", "type"]);
    assert.equal(blockSchema.alert.content, "inline");
});

test("an editor-saved body with alerts and chips converts and round-trips through the endpoint", async () => {
    seedEditorDoc("task-body:41", [{ id: "old", type: "paragraph", content: "old stale body" }]);

    const res = await post({ documentName: "task-body:41", blocks: EDITOR_BODY });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });

    const doc = persisted("task-body:41");
    assert.deepEqual(readBlocks(doc), EDITOR_BODY);
    // And the raw XML an editor reads: an `alert` element carrying exactly the
    // editor's three props, in document order (nested ones included).
    assert.deepEqual(rawAlertAttrs(doc), EDITOR_ALERT_ATTRS);
    // The chips, in document order: the mention inside the error alert first,
    // then the paragraph that holds one of each.
    assert.deepEqual(
        rawElements(doc, EDITOR_CHIPS.map((c) => c.type)),
        [EDITOR_CHIPS[0], ...EDITOR_CHIPS].map(({ type, props }) => ({ type, props }))
    );
    assert.equal(doc.getMap("threads").size, 1, "threads live in the same doc and must survive");
});

test("applyBlocksToDoc converts an editor-saved body onto an empty doc without throwing", () => {
    const doc = new Y.Doc();
    assert.doesNotThrow(() => applyBlocksToDoc(doc, EDITOR_BODY));
    assert.deepEqual(readBlocks(doc), EDITOR_BODY);
});

test("an alert with only the editor's defaults is stored at those defaults", () => {
    const doc = new Y.Doc();
    applyBlocksToDoc(doc, [{ type: "alert", content: "bare" }]);
    assert.deepEqual(rawAlertAttrs(doc), [{ textAlignment: "left", textColor: "default", type: "warning" }]);
});

test("a block type the editors do not have still fails and leaves the doc untouched", async () => {
    const seed = [alert("al-old", [text("old alert")], { type: "info" }), paragraph("p-old", [text("old body")])];
    const bogus = { id: "x", type: "notABlock", props: {}, content: [], children: [] };

    // Direct: it throws (the message is BlockNote's own and has changed
    // between versions, so only the failure is pinned).
    assert.throws(() => applyBlocksToDoc(new Y.Doc(), [bogus]));

    // Through the endpoint: a 500, and the stored doc keeps its bytes. The
    // second body mixes a valid alert with the bogus block: conversion
    // finishes before any Yjs change, so nothing of the valid half lands.
    for (const [i, blocks] of [[bogus], [alert("al-new", [text("new")]), bogus]].entries()) {
        const name = `task-body:${42 + i}`;
        seedEditorDoc(name, seed);
        const before = stored.get(name);
        const res = await post({ documentName: name, blocks });
        assert.equal(res.status, 500, `body ${i}`);
        assert.deepEqual(await res.json(), { error: "replace failed" });
        assert.ok(sameBytes(stored.get(name), before), `body ${i}: stored doc must be untouched`);
        assert.deepEqual(
            readBlocks(persisted(name)).map((b) => b.id),
            ["al-old", "p-old"]
        );
    }

    // The same for an unknown inline type, which says so by name.
    const doc = new Y.Doc();
    assert.throws(
        () => applyBlocksToDoc(doc, [{ type: "paragraph", content: [{ type: "notAChip", props: {} }] }]),
        /notAChip not found in schema/
    );
    assert.equal(doc.getXmlFragment(FRAGMENT).length, 0, "a failed conversion writes nothing");
});

test("an older alert is diff-deleted and diff-updated in a live doc, comment threads kept", async () => {
    const OLD = [
        alert("al-old", [text("old warning")], { type: "warning" }, [
            alert("al-old-child", [text("nested old alert")], { type: "info" }),
        ]),
        paragraph("p-keep", [text("keep me")]),
    ];

    // The restored version has no alert at all: the old one (and its nested
    // alert) are deleted by the diff.
    seedEditorDoc("my-note:43", OLD);
    const withoutAlert = [paragraph("p-keep", [text("keep me")]), paragraph("p-new", [text("restored")])];
    assert.equal((await post({ documentName: "my-note:43", blocks: withoutAlert })).status, 200);
    let doc = persisted("my-note:43");
    assert.deepEqual(readBlocks(doc), withoutAlert);
    assert.deepEqual(rawAlertAttrs(doc), []);
    assert.equal(doc.getMap("threads").size, 1, "threads must survive the alert being deleted");

    // The restored version keeps the alert but changes its type and text.
    seedEditorDoc("task-note:44", OLD);
    const changed = [
        alert("al-old", [text("restored error")], { type: "error", textAlignment: "center" }),
        paragraph("p-keep", [text("keep me")]),
    ];
    assert.equal((await post({ documentName: "task-note:44", blocks: changed })).status, 200);
    doc = persisted("task-note:44");
    assert.deepEqual(readBlocks(doc), changed);
    assert.deepEqual(rawAlertAttrs(doc), [{ textAlignment: "center", textColor: "default", type: "error" }]);
    assert.equal(doc.getMap("threads").size, 1, "threads must survive the alert being rewritten");
});

// What BlockNote's version decides about the Yjs structure this server writes
// (MIP-1010, BlockNote 0.57). Found by running every stored document of the
// production workspace through `applyBlocksToDoc` on 0.49 and on 0.57: all of them
// applied on both, and the structure written differed in exactly these two ways.

test("inline code combined with bold or italic is written and reads back as stored", () => {
    // BlockNote 0.57's EDITORS refuse this combination when they are handed block JSON
    // ("Invalid collection of marks for node text: bold,code"), and the web client
    // keeps its own schema permissive about it. This server must keep accepting it:
    // it is what an agent's `**\`name\`**` becomes, and 310 stored bodies carry it.
    // If a later BlockNote makes this path strict, this fails here, not in a push.
    const doc = new Y.Doc();
    const body = [
        paragraph("p-bold-code", [text("name", { bold: true, code: true }), text(" and "), text("x", { italic: true, code: true })]),
    ];

    applyBlocksToDoc(doc, body);

    assert.deepEqual(readBlocks(doc)[0].content, body[0].content);
});

test("a link is written with only its href: BlockNote 0.50 no longer stores rel and target", () => {
    const doc = new Y.Doc();
    const link = { type: "link", href: "https://example.org/x", content: [text("a link")] };

    applyBlocksToDoc(doc, [paragraph("p-link", [link])]);

    const xml = doc.getXmlFragment(FRAGMENT).toString();
    assert.match(xml, /<link href="https:\/\/example\.org\/x">/);
    assert.doesNotMatch(xml, /rel=|target=/);
});

test("a document written by 0.49, whose links carry rel and target, is updated in place and keeps its threads", () => {
    // Every document in production was written by an editor that stored them. An update
    // rewrites those marks to the new shape (a formatting change on the link text only).
    const doc = new Y.Doc();
    const link = { type: "link", href: "https://example.org/x", content: [text("a link")] };
    const body = [paragraph("p-link", [text("see "), link]), paragraph("p-keep", [text("untouched")])];
    applyBlocksToDoc(doc, body);
    const linkedRun = () => {
        const runs = [];
        const walk = (node) => {
            if (node instanceof Y.XmlText) runs.push(node);
            else node.toArray().forEach(walk);
        };
        doc.getXmlFragment(FRAGMENT).toArray().forEach(walk);
        return runs.find((run) => run.toString().includes("<link"));
    };
    const legacy = { href: "https://example.org/x", target: "_blank", rel: "noopener noreferrer nofollow" };
    linkedRun().format("see ".length, "a link".length, { link: legacy });
    doc.getMap("threads").set("t1", new Y.Map([["id", "t1"]]));
    assert.match(linkedRun().toString(), /rel="noopener noreferrer nofollow"/, "the setup wrote a legacy link");

    applyBlocksToDoc(doc, body);

    assert.doesNotMatch(linkedRun().toString(), /rel=|target=/);
    assert.deepEqual(
        readBlocks(doc).map((block) => block.content),
        body.map((block) => block.content)
    );
    assert.equal(doc.getMap("threads").size, 1, "comment threads survive an update of a legacy document");
});

test("a code block is written as plain text: a styled character in the body is not stored in it", () => {
    // BlockNote 0.52 made code blocks plain text. An older body could carry a text
    // color inside one (pasted from an editor); written back it must not.
    const doc = new Y.Doc();
    const code = {
        id: "c1",
        type: "codeBlock",
        props: { language: "javascript" },
        content: [text("const a", {}), text("=", { textColor: "rgb(225, 228, 232)" }), text(" 1;", {})],
        children: [],
    };

    applyBlocksToDoc(doc, [code]);

    const xml = doc.getXmlFragment(FRAGMENT).toString();
    assert.doesNotMatch(xml, /textColor/);
    assert.deepEqual(readBlocks(doc)[0].content, [text("const a= 1;")]);
});

// ---------------------------------------------------------------------------
// The free math and diagram blocks (MIP-1022). The oracle is NOT this schema
// agreeing with itself: `math_diagram_shapes.json` holds the block JSON and the
// Yjs XML that a real editor with `@blocknote/math-block` and
// `@blocknote/diagram-block` 0.57.0 produced for each shape, so a block this
// server writes must be byte-for-byte what the browser editor reads.
// ---------------------------------------------------------------------------

const SHAPES = JSON.parse(readFileSync(path.join(__dirname, "math_diagram_shapes.json"), "utf8"));

test("the fixture holds every shape, none of them an error", () => {
    assert.deepEqual(Object.keys(SHAPES).sort(), [
        "codeMath",
        "codeMermaid",
        "diagram",
        "diagramEmpty",
        "inlineMath",
        "mathBlock",
        "mathBlockEmpty",
        "mathBlockMultiline",
        "mathInList",
        "tableAdvanced",
        "tablePlain",
    ]);
    for (const [name, shape] of Object.entries(SHAPES)) assert.ok(shape.xml, `${name} was recorded from a real editor`);
});

// `codeMath` was recorded from an editor with no language list, which keeps a ```math
// fence as a code block of language "math". The editors that run in the browser have no
// such id (their highlighter throws on it), so this server stores `text` there (MIP-1604).
const asStored = (shape) =>
    shape === SHAPES.codeMath
        ? {
              xml: shape.xml.replace('language="math"', 'language="text"'),
              blocks: shape.blocks.map((b) => ({ ...b, props: { ...b.props, language: "text" } })),
          }
        : shape;

for (const [name, recorded] of Object.entries(SHAPES)) {
    test(`${name}: written as the Yjs XML a real editor writes, and read back as the same blocks`, () => {
        const shape = asStored(recorded);
        const doc = new Y.Doc();

        applyBlocksToDoc(doc, recorded.blocks);

        assert.equal(doc.getXmlFragment(FRAGMENT).toString(), shape.xml);
        assert.deepEqual(readBlocks(doc), shape.blocks);
    });
}

test("a math or diagram block keeps its source when it is the only thing that changes, threads kept", () => {
    const { blocks } = SHAPES.mathInList;
    const doc = new Y.Doc();
    applyBlocksToDoc(doc, [paragraph("p-first", [text("before")]), ...blocks]);
    doc.getMap("threads").set("t1", new Y.Map([["id", "t1"]]));

    // Edit only the diagram's source (the second child of the list item).
    const edited = JSON.parse(JSON.stringify(blocks));
    edited[0].children[1].content = [text("graph LR; A-->C")];
    applyBlocksToDoc(doc, [paragraph("p-first", [text("before")]), ...edited]);

    const read = readBlocks(doc);
    assert.equal(read[0].id, "p-first");
    assert.equal(read[1].children[0].content[0].text, "a^2", "the untouched math block is kept");
    assert.equal(read[1].children[1].content[0].text, "graph LR; A-->C");
    assert.equal(doc.getMap("threads").size, 1, "comment threads survive");
});

test("a body with math, inline math and a diagram converts and round-trips through the endpoint", async () => {
    const name = "my-note:77";
    seedEditorDoc(name, [paragraph("p-old", [text("old body")])]);
    const body = [
        ...SHAPES.mathBlock.blocks,
        ...SHAPES.inlineMath.blocks,
        ...SHAPES.diagram.blocks,
        ...SHAPES.codeMermaid.blocks,
    ];

    const res = await post({ documentName: name, blocks: body });

    assert.equal(res.status, 200);
    assert.deepEqual(readBlocks(persisted(name)), body);
});

test("a code block fenced mermaid stays a code block of that language, a math one is plain text (the editors have no `math` language id)", () => {
    const doc = new Y.Doc();
    applyBlocksToDoc(doc, [...SHAPES.codeMermaid.blocks, ...SHAPES.codeMath.blocks]);
    assert.deepEqual(
        readBlocks(doc).map((b) => [b.type, b.props.language]),
        [
            ["codeBlock", "mermaid"],
            ["codeBlock", "text"],
        ]
    );
});

test("the math and diagram blocks hold plain text: a styled run in their source is not stored", () => {
    const doc = new Y.Doc();
    const styled = [text("x", { bold: true }), text("^2", {})];
    applyBlocksToDoc(doc, [
        { id: "m1", type: "mathBlock", props: {}, content: styled, children: [] },
        { id: "d1", type: "diagram", props: {}, content: styled, children: [] },
    ]);
    assert.doesNotMatch(doc.getXmlFragment(FRAGMENT).toString(), /<bold/);
    assert.deepEqual(
        readBlocks(doc).map((b) => b.content),
        [[text("x^2")], [text("x^2")]]
    );
});
