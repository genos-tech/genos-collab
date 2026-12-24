// Who sent each comment, by the server's own record (MIP-3644). A REAL Hocuspocus, the REAL browser
// client and BlockNote's own thread store. The table is a stand-in here; `commentAuthors.pg.test.js`
// checks the same statements against Postgres.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Connection, Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import * as encoding from "lib0/encoding";
import { YjsThreadStore } from "@blocknote/core/yjs";
import { DefaultThreadStoreAuth } from "@blocknote/core/comments";
import * as Y from "yjs";

import { commentAuthors, wordsHash } from "./commentAuthors.js";
import { readThreads } from "./threadsRead.js";
import { newStore, run, TRANSACTION_ORIGIN } from "./threadsWrite.js";
import { applyViewerComment } from "./viewerComments.js";

const ANNA = "11111111-1111-1111-1111-111111111111";
const BEN = "22222222-2222-2222-2222-222222222222";
const VIEWER = "33333333-3333-3333-3333-333333333333";
const NAME = "my-note:1";

const fakePool = () => {
    const rows = new Map();
    let failures = 0;
    let hangs = 0;
    return {
        rows,
        // The next `n` statements fail; every one, without `n`.
        break: (n = Infinity) => (failures = n),
        // The next `n` statements get no answer; every one, without `n`.
        hang: (n = Infinity) => (hangs = n),
        async query(sql, params) {
            if (hangs > 0) {
                hangs -= 1;
                return new Promise(() => {});
            }
            if (failures > 0) {
                failures -= 1;
                throw new Error("database is away");
            }
            if (sql.startsWith("CREATE")) return { rows: [] };
            if (sql.trimStart().startsWith("INSERT")) {
                const [document_name, ids, threadIds, sentBys, wordsBys, hashes, there] = params;
                ids.forEach((comment_id, i) => {
                    const [thread_id, sent_by, words_by, words_hash] = [threadIds[i], sentBys[i], wordsBys[i], hashes[i]];
                    const key = `${document_name} ${comment_id}`;
                    const row = rows.get(key);
                    if (!row) rows.set(key, { document_name, comment_id, thread_id, sent_by, words_by, words_hash });
                    else if (row.sent_by && row.words_by === row.sent_by && row.words_hash !== words_hash && !there) {
                        Object.assign(row, { words_by, words_hash });
                    }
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
const FAST = { tryWaitMs: 50, retryDelaysMs: [10], readWaitMs: 100, stopWaitMs: 100 };
const open = [];
afterEach(async () => {
    for (const close of open.splice(0).reverse()) await close();
});

// A server that has stored nothing, as after a restart before the delayed save.
const serve = async (authors, stored = null) => {
    const server = new Hocuspocus({
        port: 0,
        quiet: true,
        async onAuthenticate({ token, connection }) {
            if (token === VIEWER) connection.readOnly = true;
            return { userId: token };
        },
        async beforeHandleMessage({ connection, document, update }) {
            authors.received(connection, update);
            applyViewerComment({ connection, document, message: update, logger });
        },
        async afterLoadDocument({ document }) {
            authors.watch(document);
        },
        extensions: [new Database({ fetch: async () => stored, store: async () => {} })],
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
    return { doc, close, store, socket };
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
const read = async (server, authors) => {
    const sources = new Map();
    return authors.confirm(NAME, readThreads(server.documents.get(NAME), sources), sources);
};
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

test("words another person changed stay unconfirmed", async () => {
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
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
});

// A thread with one comment, written into `doc` by hand, without the fields in `omit`.
const byHand = (doc, userId, { id = "c9", thread = "t9", text = "by hand", omit = [] } = {}) => {
    const fields = Object.entries({ id, userId, body: said(text), createdAt: 1 });
    const list = new Y.Array();
    list.push([new Y.Map(fields.filter(([key]) => !omit.includes(key)))]);
    doc.getMap("threads").set(thread, new Y.Map(Object.entries({ id: thread, comments: list, createdAt: 1 })));
};
// A message as a client that writes its own sends it: a live edit, or with `step` 1 the answer to
// "what am I missing".
const sendUpdate = (person, update, step = 2) => {
    const message = encoding.createEncoder();
    encoding.writeVarString(message, NAME);
    encoding.writeVarUint(message, 0);
    encoding.writeVarUint(message, step);
    encoding.writeVarUint8Array(message, update);
    person.socket.send(encoding.toUint8Array(message));
};

test("what a browser brings when it connects is not credited to it", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const doc = new Y.Doc();
    byHand(doc, BEN);
    await connect(server, BEN, doc);
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
});

test("what waits for another person's edit is not credited to that person", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    ben.doc.getText("t").insert(0, "a");
    await settle();
    // Written on top of Ben's next keystroke, which has not happened yet.
    const next = new Y.Doc();
    Y.applyUpdate(next, Y.encodeStateAsUpdate(ben.doc));
    next.clientID = ben.doc.clientID;
    next.getText("t").insert(1, "b");
    const waiting = new Y.Doc();
    Y.applyUpdate(waiting, Y.encodeStateAsUpdate(next));
    waiting.transact(() => {
        waiting.getText("t").insert(2, "c");
        byHand(waiting, BEN);
    });
    sendUpdate(anna, Y.encodeStateAsUpdate(waiting, Y.encodeStateVector(next)));
    await settle();
    assert.equal(server.documents.get(NAME).getMap("threads").size, 0);
    ben.doc.getText("t").insert(1, "b");
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
    assert.deepEqual([...pool.rows.values()].map((row) => row.sent_by), [""]);
});

const copyOf = (doc, id) => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    if (id) copy.clientID = id;
    return copy;
};
const changeOf = (doc, change) => {
    const before = Y.encodeStateVector(doc);
    doc.transact(change);
    return Y.encodeStateAsUpdate(doc, before);
};

test("a live edit is credited with the words it carried, not with others in their place", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    ben.doc.getMap("x").set("k", 1);
    await settle();
    const benClient = ben.doc.clientID;
    // How far into a new thread's values the words are.
    const trial = copyOf(ben.doc, benClient);
    const start = Y.getState(trial.store, benClient);
    await newStore(trial, BEN).createThread({ initialComment: { body: said("x") } });
    const [trialThread] = trial.getMap("threads").keys();
    const offset = yComment(trial, trialThread)._map.get("body").id.clock - start;

    const base = copyOf(anna.doc, 5);
    byHand(base, BEN, { omit: ["id", "body"] });
    sendUpdate(anna, Y.encodeStateAsUpdate(base, Y.encodeStateVector(anna.doc)));
    await settle();
    // Values under Ben's client id, sent just before his own.
    const fill = (doc, count) => {
        for (let i = 0; i < count; i++) doc.getMap("fill").set(`f${i}`, i);
    };
    const first = copyOf(base, benClient);
    const values = changeOf(first, () => {
        fill(first, offset);
        yComment(first, "t9").set("body", said("other words"));
    });
    // A change that has to wait for Ben's next values, and then names and touches the same comment.
    const ahead = copyOf(base, benClient);
    ahead.transact(() => {
        fill(ahead, offset + 1);
        ahead.getArray("w").push([0]);
    });
    const waits = copyOf(ahead, 5);
    const touch = changeOf(waits, () => {
        waits.getArray("w").push([1]);
        yComment(waits, "t9").set("id", "c9");
        yComment(waits, "t9").set("body", said("not kept"));
    });
    for (const update of [values, touch]) sendUpdate(anna, update);
    await ben.store.createThread({ initialComment: { body: said("kind words") } });
    await settle();
    assert.equal(yComment(server.documents.get(NAME), "t9").get("body")[0].content, "other words");
    assert.equal(yComment(server.documents.get(NAME), "t9").get("id"), "c9");
    assert.deepEqual((await confirmed(server, authors)).filter(([, yes]) => yes), []);
});

test("a comment its writer deleted is not confirmed when another person puts it back", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    const threadId = await comment(ben, "first");
    await ben.store.addComment({ threadId, comment: { body: said("second") } });
    await ben.store.addComment({ threadId, comment: { body: said("kept") } });
    await settle();
    const [first, second] = [0, 1].map((i) => yComment(anna.doc, threadId, i));
    const saved = first.toJSON();
    const words = second.get("body");
    await ben.store.deleteComment({ threadId, commentId: saved.id });
    await ben.store.deleteComment({ threadId, commentId: second.get("id"), softDelete: true });
    await settle();
    anna.doc.transact(() => {
        anna.doc.getMap("threads").get(threadId).get("comments").insert(0, [new Y.Map(Object.entries(saved))]);
        second.set("body", words);
        second.delete("deletedAt");
    });
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, false], [BEN, false], [BEN, true]]);
});

test("a copy that is not an entry of its own is not confirmed when the first is hidden", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const threadId = await comment(await connect(server, BEN), "yes, agreed");
    const thread = anna.doc.getMap("threads").get(threadId);
    const plain = { id: threadId, createdAt: 1, comments: [thread.get("comments").get(0).toJSON()] };
    anna.doc.transact(() => {
        thread.set("deletedAt", 1);
        anna.doc.getMap("threads").set("plain", plain);
    });
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
});

// `arrives` puts a comment that names Ben on a server that then loses it; Ben's browser still has it,
// and sends it as a live edit.
const comesBack = async (arrives) => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const before = await serve(authors);
    const anna = await connect(before, ANNA);
    const ben = await connect(before, BEN);
    await arrives(anna);
    await settle();
    const cache = Y.encodeStateAsUpdate(ben.doc);
    anna.close();
    ben.close();
    const after = await serve(authors);
    const again = await connect(after, BEN);
    Y.applyUpdate(again.doc, cache, "local copy");
    await settle();
    const answers = await confirmed(after, authors);
    assert.ok(answers.length > 0);
    return answers.filter(([, yes]) => yes);
};

test("a comment that arrived without a known sender is credited to nobody later", async () => {
    const elsewhere = new Y.Doc();
    byHand(elsewhere, BEN);
    assert.deepEqual(await comesBack((anna) => sendUpdate(anna, Y.encodeStateAsUpdate(elsewhere), 1)), []);
    const idLater = async (anna) => {
        byHand(anna.doc, BEN, { omit: ["id"] });
        await settle();
        yComment(anna.doc, "t9").set("id", "c9");
    };
    assert.deepEqual(await comesBack(idLater), []);
});

test("an id the table cannot hold does not stop the others from being recorded", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    anna.doc.transact(() => {
        byHand(anna.doc, ANNA);
        byHand(anna.doc, ANNA, { id: "a\u0000b", thread: "t8" });
    });
    await settle();
    assert.deepEqual([...pool.rows.values()].map((row) => row.comment_id), ["c9"]);
});

test("a comment that was there when the document was loaded is credited to nobody", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger });
    const stored = new Y.Doc();
    byHand(stored, BEN);
    const server = await serve(authors, Y.encodeStateAsUpdate(stored));
    const ben = await connect(server, BEN);
    yComment(ben.doc, "t9").set("body", said("changed"));
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
});

test("a write is tried again when the database was away for a moment", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger, ...FAST });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    pool.break(1);
    const threadId = await comment(anna, "first");
    pool.hang(1);
    await anna.store.addComment({ threadId, comment: { body: said("second") } });
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[ANNA, true], [ANNA, true]]);
});

test("a table whose first try gets no answer is tried again", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger, ...FAST });
    pool.hang(1);
    await authors.ensureTable();
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    await comment(anna, "first");
    assert.deepEqual(await confirmed(server, authors), [[ANNA, true]]);
});

test("changes that wait for one write are recorded in the order they came", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger, tryWaitMs: 5000, retryDelaysMs: [600], readWaitMs: 3000 });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    const threadId = await comment(ben, "first");
    const commentId = yComment(ben.doc, threadId).get("id");
    pool.break(1);
    await comment(anna, "holds up the queue");
    await ben.store.updateComment({ threadId, commentId, comment: { body: said("mine") } });
    await settle();
    yComment(anna.doc, threadId).set("body", said("other words"));
    await settle();
    await ben.store.updateComment({ threadId, commentId, comment: { body: said("mine again") } });
    await settle();
    assert.deepEqual((await confirmed(server, authors)).find(([userId]) => userId === BEN), [BEN, false]);
});

// Ben's browser sends its whole local copy as a live edit when it opens a document.
const reopens = async (server, cache) => {
    const ben = await connect(server, BEN);
    sendUpdate(ben, cache);
    Y.applyUpdate(ben.doc, cache, "local copy");
    await settle();
    return ben;
};
// A change of `field` of comment t9 by Anna that waits for Ben's next edit.
const waitsFor = (server, ben, change) => {
    const ahead = copyOf(server.documents.get(NAME), ben.doc.clientID);
    ahead.getArray("w").push([0]);
    const waits = copyOf(ahead, 5);
    return changeOf(waits, () => {
        waits.getArray("w").push([1]);
        change(waits);
    });
};

test("a person is not credited with other people's words that their browser sent along", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const first = await connect(server, BEN);
    byHand(anna.doc, BEN);
    const threadId = await comment(first, "kind words");
    const body = yComment(anna.doc, threadId).get("body");
    const other = copyOf(anna.doc, 7);
    sendUpdate(anna, changeOf(other, () => yComment(other, threadId).set("body", said("other words"))), 1);
    await settle();
    assert.notDeepEqual(yComment(first.doc, threadId).get("body"), body);
    const cache = Y.encodeStateAsUpdate(first.doc);
    first.close();
    const ben = await reopens(server, cache);
    sendUpdate(anna, waitsFor(server, ben, (doc) => {
        yComment(doc, "t9").set("id", "c8");
        yComment(doc, threadId).set("id", yComment(doc, threadId).get("id"));
    }));
    await settle();
    ben.doc.getArray("w").push([0]);
    await settle();
    assert.equal(yComment(server.documents.get(NAME), "t9").get("id"), "c8");
    assert.deepEqual(await confirmed(server, authors), [[BEN, false], [BEN, false]]);
});

test("a change of words by nobody known is remembered when the server loses it", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const before = await serve(authors);
    const anna = await connect(before, ANNA);
    const ben = await connect(before, BEN);
    const threadId = await comment(ben, "kind words");
    const stored = Y.encodeStateAsUpdate(before.documents.get(NAME));
    const other = copyOf(anna.doc, 7);
    sendUpdate(anna, changeOf(other, () => yComment(other, threadId).set("body", said("other words"))), 1);
    await settle();
    const cache = Y.encodeStateAsUpdate(ben.doc);
    anna.close();
    ben.close();
    const after = await serve(authors, stored);
    await reopens(after, cache);
    assert.equal(yComment(after.documents.get(NAME), threadId).get("body")[0].content, "other words");
    assert.deepEqual(await confirmed(after, authors), [[BEN, false]]);
});

test("a comment that comes with a person's edit from another client id is not credited to them", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    // Anna's comment waits for something only Ben has; his browser brings both.
    const only = new Y.Doc();
    only.getArray("w").push([0]);
    const waits = copyOf(only, 5);
    const waiting = changeOf(waits, () => {
        waits.getArray("w").push([1]);
        byHand(waits, BEN);
    });
    sendUpdate(anna, waiting);
    await settle();
    assert.equal(server.documents.get(NAME).getMap("threads").size, 0);
    sendUpdate(ben, Y.encodeStateAsUpdate(waits));
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
});

test("a person who only changed the words is not the sender of a comment that has no record", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger, ...FAST });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    pool.break(2);
    byHand(anna.doc, BEN);
    await settle();
    assert.equal(pool.rows.size, 0);
    yComment(ben.doc, "t9").set("body", said("changed"));
    await settle();
    assert.deepEqual(await confirmed(server, authors), [[BEN, false]]);
    assert.deepEqual([...pool.rows.values()].map((row) => row.sent_by), [""]);
});

test("an older stored document does not undo what is recorded of newer words", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const before = await serve(authors);
    const ben = await connect(before, BEN);
    const threadId = await comment(ben, "first");
    const older = Y.encodeStateAsUpdate(before.documents.get(NAME));
    await ben.store.updateComment({ threadId, commentId: yComment(ben.doc, threadId).get("id"), comment: { body: said("newer") } });
    await settle();
    assert.deepEqual(await confirmed(before, authors), [[BEN, true]]);
    ben.close();
    const after = await serve(authors, older);
    await connect(after, BEN, ben.doc);
    await settle();
    assert.equal(yComment(after.documents.get(NAME), threadId).get("body")[0].content, "newer");
    assert.deepEqual(await confirmed(after, authors), [[BEN, true]]);
});

// A document with the record on it, and a way to apply a message the way the server does.
const alone = (pool = fakePool()) => {
    const authors = commentAuthors({ pool, logger, ...FAST });
    const doc = new Y.Doc();
    doc.name = NAME;
    authors.watch(doc);
    // `names`: the client ids in each presence message that follows the opening question.
    const as = (userId, ...names) => {
        const connection = Object.assign(Object.create(Connection.prototype), { context: { userId } });
        const send = (type, write) => {
            const encoder = encoding.createEncoder();
            encoding.writeVarString(encoder, NAME);
            encoding.writeVarUint(encoder, type);
            write(encoder);
            authors.received(connection, encoding.toUint8Array(encoder));
        };
        const sync = (step, bytes) =>
            send(0, (encoder) => {
                encoding.writeVarUint(encoder, step);
                encoding.writeVarUint8Array(encoder, bytes);
            });
        sync(0, new Uint8Array([0]));
        for (const clients of names) {
            const states = encoding.createEncoder();
            encoding.writeVarUint(states, clients.length);
            for (const client of clients) {
                encoding.writeVarUint(states, client);
                encoding.writeVarUint(states, 1);
                encoding.writeVarString(states, "{}");
            }
            send(1, (encoder) => encoding.writeVarUint8Array(encoder, encoding.toUint8Array(states)));
        }
        return (update) => {
            sync(2, update);
            Y.applyUpdate(doc, update, connection);
        };
    };
    const marks = async () => {
        const sources = new Map();
        const threads = await authors.confirm(NAME, readThreads(doc, sources), sources);
        return threads.flatMap((t) => t.comments.map((c) => [c.body[0].content, c.confirmed === true]));
    };
    return { doc, as, marks };
};

test("words are compared with what was sent, also when edits arrive out of order", async () => {
    const { doc, as, marks } = alone();
    const mine = new Y.Doc();
    const [anna, ben] = [as(ANNA, [5]), as(BEN, [mine.clientID])];
    ben(changeOf(mine, () => mine.getArray("w").push([0])));
    const first = changeOf(mine, () => mine.getArray("w").push([1]));
    const start = copyOf(mine, mine.clientID);
    const words = (from, text) => {
        const copy = copyOf(from, mine.clientID);
        return changeOf(copy, () => byHand(copy, BEN, { text }));
    };
    // Other words at the same place wait first, then Ben's own, then what both wait for.
    anna(words(start, "other words"));
    ben(words(start, "kind words"));
    ben(first);
    assert.equal(doc.getMap("threads").size, 1);
    const [[text, yes]] = await marks();
    assert.equal(yes, text === "kind words");
});

test("only the client id a browser names as its own when it opens the document counts", async () => {
    for (const [names, yes] of [
        [[[7]], true],
        [[[8], [7]], false],
        [[[7, 8]], false],
        [[[7, 8], [7]], false],
        [[], false],
    ]) {
        const { as, marks } = alone();
        const mine = copyOf(new Y.Doc(), 7);
        as(BEN, ...names)(changeOf(mine, () => byHand(mine, BEN)));
        assert.deepEqual(await marks(), [["by hand", yes]], JSON.stringify(names));
    }
});

test("a later change by the server credits nobody with words that were there before it", async () => {
    const { doc, as, marks } = alone();
    doc.transact(() => byHand(doc, ANNA), TRANSACTION_ORIGIN);
    const other = copyOf(doc, 5);
    as(ANNA, [5])(changeOf(other, () => yComment(other, "t9").set("userId", BEN)));
    doc.transact(() => yComment(doc, "t9").set("id", "c8"), TRANSACTION_ORIGIN);
    await settle();
    assert.deepEqual(await marks(), [["by hand", false]]);
});

test("what a server handed on without having it recorded is not credited to who brings it back", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const before = await serve(authors);
    const anna = await connect(before, ANNA);
    // A comment in a thread that Anna has not sent yet.
    const thread = copyOf(anna.doc, 5);
    const first = changeOf(thread, () => byHand(thread, BEN, { omit: ["id", "userId", "body"] }));
    const inIt = copyOf(thread, 6);
    const waiting = changeOf(inIt, () => {
        const comment = yComment(inIt, "t9");
        for (const [key, value] of [["id", "c9"], ["userId", BEN], ["body", said("other words")]]) comment.set(key, value);
    });
    sendUpdate(anna, waiting);
    await settle();
    const viewer = await connect(before, VIEWER);
    assert.ok(viewer.doc.store.pendingStructs);
    viewer.close();
    anna.close();
    const after = await serve(authors);
    const again = await connect(after, ANNA);
    sendUpdate(again, first);
    await settle();
    Y.applyUpdate(viewer.doc, first);
    const ben = await reopens(after, Y.encodeStateAsUpdate(viewer.doc));
    await settle();
    assert.equal(yComment(after.documents.get(NAME), "t9").get("body")[0].content, "other words");
    assert.deepEqual(await confirmed(after, authors), [[BEN, false]]);
    // Ben's own next comment is his.
    await comment(ben, "mine");
    assert.deepEqual((await confirmed(after, authors)).map(([, yes]) => yes).sort(), [false, true]);
});

test("an open tab is still credited when somebody else's browser brought its last edits back", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const before = await serve(authors);
    const anna = await connect(before, ANNA);
    const ben = await connect(before, BEN);
    const threadId = await comment(ben, "first");
    anna.close();
    ben.close();
    const after = await serve(authors);
    await connect(after, ANNA, anna.doc);
    await settle();
    const again = await connect(after, BEN, ben.doc);
    await again.store.addComment({ threadId, comment: { body: said("second") } });
    await settle();
    assert.deepEqual(await confirmed(after, authors), [[BEN, true], [BEN, true]]);
});

test("an open tab is still credited after the server restarted", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const before = await serve(authors);
    const ben = await connect(before, BEN);
    const threadId = await comment(ben, "first");
    const state = Y.encodeStateAsUpdate(before.documents.get(NAME));
    ben.close();
    const after = await serve(authors, state);
    const again = await connect(after, BEN, ben.doc);
    await again.store.addComment({ threadId, comment: { body: said("second") } });
    await settle();
    assert.deepEqual(await confirmed(after, authors), [[BEN, true], [BEN, true]]);
});

test("a database that does not answer holds up no reader, no delete and no stop", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger, ...FAST });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    pool.hang();
    errors.length = 0;
    const threadId = await comment(anna, "first");
    assert.equal(yComment(ben.doc, threadId).get("userId"), ANNA, "editing goes on");
    assert.deepEqual(await confirmed(server, authors), [[ANNA, false]]);
    await authors.forget(NAME);
    await authors.stop();
    assert.equal(errors.length, 3);
});

test("a table that cannot be made is no error for the caller, and is made with a later write", async () => {
    const pool = fakePool();
    const authors = commentAuthors({ pool, logger, ...FAST });
    pool.break(1);
    await authors.ensureTable();
    const server = await serve(authors);
    await comment(await connect(server, ANNA), "first");
    assert.deepEqual(await confirmed(server, authors), [[ANNA, true]]);
});

test("a copy of a comment is not confirmed, in another thread or beside the first", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const anna = await connect(server, ANNA);
    const ben = await connect(server, BEN);
    const threadId = await comment(ben, "yes, agreed");
    const other = await comment(anna, "another question");
    const original = yComment(anna.doc, threadId).toJSON();
    const copyInto = (id) => anna.doc.getMap("threads").get(id).get("comments").push([new Y.Map(Object.entries(original))]);
    const bens = async () => (await confirmed(server, authors)).filter(([userId]) => userId === BEN);

    copyInto(other);
    await settle();
    assert.deepEqual(await bens(), [[BEN, false], [BEN, false]]);
    anna.doc.getMap("threads").get(threadId).get("comments").delete(0, 1);
    await settle();
    assert.deepEqual(await bens(), [[BEN, false]]);
});

test("a viewer's comment is confirmed as theirs", async () => {
    const authors = commentAuthors({ pool: fakePool(), logger });
    const server = await serve(authors);
    const viewer = await connect(server, VIEWER);
    await comment(viewer, "from a viewer");
    assert.deepEqual(await confirmed(server, authors), [[VIEWER, true]]);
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
