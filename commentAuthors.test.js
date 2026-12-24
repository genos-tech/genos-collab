// Who sent each comment, by the server's own record (MIP-3644). A REAL Hocuspocus, the REAL browser
// client and BlockNote's own thread store. The table is a stand-in here; `commentAuthors.pg.test.js`
// checks the same statements against Postgres.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { YjsThreadStore } from "@blocknote/core/yjs";
import { DefaultThreadStoreAuth } from "@blocknote/core/comments";
import * as Y from "yjs";

import { commentAuthors, wordsHash } from "./commentAuthors.js";
import { readThreads } from "./threadsRead.js";
import { newStore, run } from "./threadsWrite.js";

const ANNA = "11111111-1111-1111-1111-111111111111";
const BEN = "22222222-2222-2222-2222-222222222222";
const NAME = "my-note:1";

const fakePool = () => {
    const rows = new Map();
    let broken = false;
    return {
        rows,
        break: () => (broken = true),
        async query(sql, params) {
            if (broken) throw new Error("database is away");
            if (sql.trimStart().startsWith("INSERT")) {
                const [document_name, ids, senders, hashes] = params;
                ids.forEach((comment_id, i) => {
                    const [sender, words_hash] = [senders[i], hashes[i]];
                    const key = `${document_name} ${comment_id}`;
                    const row = rows.get(key);
                    if (!row) rows.set(key, { document_name, comment_id, sent_by: sender, words_by: sender, words_hash });
                    else if (row.words_hash !== words_hash) Object.assign(row, { words_by: sender, words_hash });
                });
                return { rows: [] };
            }
            if (sql.trimStart().startsWith("SELECT")) return { rows: [...rows.values()].filter((r) => r.document_name === params[0]) };
            for (const [key, row] of rows) if (row.document_name === params[0]) rows.delete(key);
            return { rows: [] };
        },
    };
};

const errors = [];
const logger = { info() {}, warn() {}, error: (...args) => errors.push(args.join(" ")) };
const open = [];
afterEach(async () => {
    for (const close of open.splice(0).reverse()) await close();
});

// A server that has stored nothing, as after a restart before the delayed save.
const serve = async (authors) => {
    const server = new Hocuspocus({
        port: 0,
        quiet: true,
        async onAuthenticate({ token }) {
            return { userId: token };
        },
        async afterLoadDocument({ document }) {
            authors.watch(document);
        },
        extensions: [new Database({ fetch: async () => null, store: async () => {} })],
    });
    await server.listen();
    open.push(() => server.destroy());
    return server;
};

const connect = async (server, userId, doc = new Y.Doc()) => {
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.address.port}`, WebSocketPolyfill: WebSocket });
    let provider;
    await new Promise((resolve) => {
        provider = new HocuspocusProvider({ websocketProvider: socket, name: NAME, document: doc, token: userId, onSynced: resolve });
    });
    const close = () => {
        provider.destroy();
        socket.destroy();
    };
    open.push(async () => close());
    const store = new YjsThreadStore(userId, doc.getMap("threads"), new DefaultThreadStoreAuth(userId, "editor"));
    return { doc, close, store };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const said = (text) => [{ type: "paragraph", content: text }];
const comment = async (person, text) => {
    const thread = await person.store.createThread({ initialComment: { body: said(text) } });
    await settle();
    return thread.id;
};
const yComment = (doc, threadId, index = 0) => doc.getMap("threads").get(threadId).get("comments").get(index);

// What read-threads answers for the server's document.
const read = async (server, authors) => authors.confirm(NAME, readThreads(server.documents.get(NAME)));
const confirmed = async (server, authors) =>
    (await read(server, authors)).flatMap((t) => t.comments.map((c) => [c.userId, c.confirmed === true]));

test("a person's own comment and reply are confirmed", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    const threadId = await comment(anna, "first");
    await ben.store.addComment({ threadId, comment: { body: said("reply") } });
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[ANNA, true], [BEN, true]]);
});

test("a comment that names somebody other than its sender is not confirmed, and is left as it is", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    await comment({ store: newStore(anna.doc, BEN) }, "not Ben's words");
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
});

test("a comment another person's browser sends back after a restart keeps its writer", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger });
    const before = await serve(authors);
    const anna = await connect(before, ANNA);
    const ben = await connect(before, BEN);
    await comment(ben, "from Ben");
    ben.close();
    anna.close();

    const after = await serve(authors);
    await connect(after, ANNA, anna.doc);
    await settle();
    assert.deepEqual(await confirmed(after, authors), [[BEN, true]]);
});

test("words another person changed are not confirmed, until the writer writes them again", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    const threadId = await comment(ben, "kind words");
    yComment(anna.doc, threadId).set("body", said("other words"));
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
    await ben.store.updateComment({ threadId, commentId: yComment(ben.doc, threadId).get("id"), comment: { body: said("mine again") } });
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, true]]);
});

test("a comment put in again under the same id with other words is not confirmed", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    const threadId = await comment(ben, "kind words");
    const copy = new Y.Map(Object.entries(yComment(anna.doc, threadId).toJSON()));
    copy.set("body", said("other words"));
    const list = anna.doc.getMap("threads").get(threadId).get("comments");
    anna.doc.transact(() => {
        list.delete(0, 1);
        list.insert(0, [copy]);
    });
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
});

test("resolving a thread and reacting change nothing", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    const threadId = await comment(ben, "done?");
    await anna.store.resolveThread({ threadId });
    await anna.store.addReaction({ threadId, commentId: yComment(anna.doc, threadId).get("id"), emoji: "x" });
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, true]]);
});

test("a comment the server writes for a person is confirmed as theirs", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const threadId = await comment(anna, "question");
    await run(server, NAME, (doc) => {
        newStore(doc, BEN).addComment({ threadId, comment: { body: said("answer") } }).catch(() => {});
    });
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[ANNA, true], [BEN, true]]);
});

test("without the record nothing is confirmed and every comment is still returned", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    await comment(anna, "first");
    pool.break();
    errors.length = 0;
    assert.deepEqual(await confirmed(server, authors), [[ANNA, false]]);
    assert.equal(errors.length, 1);
});

test("forgetting a document removes its records", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger });
    const server = await serve(authors);
    await comment(await connect(server, ANNA), "first");
    assert.equal(pool.rows.size, 1);
    await authors.forget(NAME);
    assert.equal(pool.rows.size, 0);
});

test("the words hash does not depend on the order of keys", () => {
    assert.equal(wordsHash([{ a: 1, b: { c: 2, d: 3 } }]), wordsHash([{ b: { d: 3, c: 2 }, a: 1 }]));
    assert.notEqual(wordsHash(said("a")), wordsHash(said("b")));
});
