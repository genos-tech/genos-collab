// Who sent each comment, by this server's own record (MIP-3644).
//
// A comment inside a note or a task's text lives only in the shared document, which every client
// writes. This keeps, outside the document, who first sent each comment here, in which thread, and
// who last changed its words. `read-threads` marks a comment `confirmed` only when both are its
// `userId`, the thread is the one recorded, its words are the very entry recorded (the same place in
// the document's history, not only the same text), and no other comment has its id. Nothing in the
// document is ever changed for it.
//
// A browser's live edit is not proof of who wrote what is in it: a browser also sends its whole local
// copy that way, other people's words included. What a person writes now comes from the Yjs client id
// that their browser made for this one opening of the document, and names when it connects
// (`sessionOf`). So a person is credited only with words that are new to this server, that their own
// live edit carried as they stand, and that come from that client id; with a new comment, only when its
// id came the same way. A comment that arrives any other way, or was there when the document was
// loaded, is recorded as sent by nobody known, and a change of its words that nobody can be credited
// with is recorded too.
//
// The record is written as a comment arrives, not with the delayed store. Once somebody else, or nobody
// known, has changed a comment's words it stays unconfirmed. Every doubt (no record, a failed write,
// words that changed unseen) leaves a comment unconfirmed.
//
// The editor does not depend on any of this: a table that cannot be made or reached costs
// confirmations, never an edit, a start or a stop.

import { createHash } from "node:crypto";
import { Connection, IncomingMessage, MessageType } from "@hocuspocus/server";
import * as decoding from "lib0/decoding";
import * as Y from "yjs";

import { THREADS_ROOT } from "./serverOnlyMetadata.js";
import { TRANSACTION_ORIGIN } from "./threadsWrite.js";

export const TABLE = "yjs_comment_authors";
const MAX_ID_CHARS = 200;
const MAX_USER_CHARS = 64;
// y-protocols' sync sub-messages: the question "what am I missing", and a live edit.
const SYNC_STEP_1 = 0;
const SYNC_UPDATE = 2;
// How many of a connection's last values are remembered until their message is applied.
const MAX_DELIVERED = 1000;
// The sender of a comment that nobody can be credited with.
const NOBODY = "";
// How long one try of a write may take, the pauses between the tries, and how long a reader and a stop
// wait for the database. genos-api's shortest wait for `read-threads` is 2 s, and the comments must
// still arrive in it.
const TRY_WAIT_MS = 10000;
const RETRY_DELAYS_MS = [1000, 4000];
const READ_WAIT_MS = 1000;
const STOP_WAIT_MS = 5000;

// The record has connections of its own, so that a table that does not answer never takes one from the
// documents. The limits end a statement and free its connection before a try is given up.
const STATEMENT_MS = TRY_WAIT_MS - 2000;
export const POOL_LIMITS = {
    max: 2,
    statement_timeout: STATEMENT_MS,
    query_timeout: STATEMENT_MS,
    connectionTimeoutMillis: STATEMENT_MS,
};

// An id the table can hold exactly. A comment with any other is not recorded, so it is never confirmed,
// and it does not stop the others from being recorded.
const isStorableId = (id) =>
    typeof id === "string" && id !== "" && id.length <= MAX_ID_CHARS && id.isWellFormed() && !id.includes("\0");

export const userKey = (id) => (typeof id === "string" ? id.toLowerCase().replaceAll("-", "") : "");

const sorted = (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
        : value;

export const wordsHash = (body) => createHash("sha256").update(JSON.stringify(body, sorted) ?? "").digest("hex");

// `work`, or an error after `ms`.
const within = (ms, work) => {
    let timer;
    const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

// The entry that holds a field of a comment, `{client, clock, value}`, or null when it is not one plain
// value.
function entryOf(comment, field) {
    const value = comment.get(field);
    if (value === undefined || value === null || value instanceof Y.AbstractType) return null;
    const item = comment._map.get(field);
    return { client: item.id.client, clock: item.id.clock + item.length - 1, value };
}

// The entry that holds a comment's words, or null: a deleted comment has none to vouch for.
const wordsOf = (comment) =>
    comment instanceof Y.Map && !comment.get("deletedAt") ? entryOf(comment, "body") : null;

// What is recorded of the words: the text and the entry that holds it.
const entryHash = ({ client, clock, value }) => wordsHash([client, clock, value]);

const commentsOf = (thread) => {
    const comments = thread instanceof Y.Map ? thread.get("comments") : null;
    return comments instanceof Y.Array ? comments.toArray() : [];
};

// A connection's message: `{type, step, body}`, `step` only for a sync message.
function parsed(message) {
    const incoming = new IncomingMessage(message);
    incoming.readVarString(); // the document
    const type = incoming.readVarUint();
    const sync = type === MessageType.Sync || type === MessageType.SyncReply;
    return { type, step: sync ? incoming.readVarUint() : null, body: incoming };
}

// The one client id a presence message names as here, or null.
function clientNamed({ type, body }) {
    if (type !== MessageType.Awareness) return null;
    const decoder = decoding.createDecoder(body.readVarUint8Array());
    if (decoding.readVarUint(decoder) !== 1) return null;
    const client = decoding.readVarUint(decoder);
    decoding.readVarUint(decoder); // the clock
    return JSON.parse(decoding.readVarString(decoder)) === null ? null : client;
}

// A value as it is remembered and compared: only what can be a comment's id or its words (a list of
// blocks).
const print = (value) =>
    Array.isArray(value) ? wordsHash(value) : typeof value === "string" && value.length <= MAX_ID_CHARS ? `=${value}` : null;

// `{client, clock, print}` of each value in `structs` that can be a comment's id or words.
const valuesIn = (structs) =>
    structs.flatMap(({ id, content }) =>
        content instanceof Y.ContentAny
            ? content.arr
                  .map((value, i) => ({ client: id.client, clock: id.clock + i, print: print(value) }))
                  .filter((value) => value.print !== null)
            : [],
    );

// The comments that `events` (a `threads` observeDeep batch) added or gave new words or an id. The paths are
// those of `stripServerOnlyMetadata`.
export function touchedComments(threads, events) {
    const touched = new Set();
    const add = (list) => list.forEach((comment) => comment instanceof Y.Map && touched.add(comment));
    for (const event of events) {
        const [threadId, field] = event.path;
        if (event.path.length === 0) {
            for (const key of event.keysChanged ?? []) add(commentsOf(threads.get(key)));
        } else if (event.path.length === 1) {
            if (event.keysChanged?.has("comments")) add(commentsOf(threads.get(threadId)));
        } else if (event.path.length === 2 && field === "comments") {
            for (const item of event.changes.added) add(item.content.getContent());
        } else if (event.path.length >= 3 && field === "comments") {
            const comment = commentsOf(threads.get(threadId))[event.path[2]];
            const changed = (key) => (event.path.length > 3 ? event.path[3] === key : event.keysChanged?.has(key));
            if (changed("body") || changed("id")) add([comment]);
        }
    }
    return [...touched];
}

export function commentAuthors({ pool, logger, tryWaitMs = TRY_WAIT_MS, retryDelaysMs = RETRY_DELAYS_MS, readWaitMs = READ_WAIT_MS, stopWaitMs = STOP_WAIT_MS }) {
    // Connection → `{client}`, the Yjs client id its browser writes with. The provider asks what it is
    // missing and names that id right after, in one go. Any later presence message can name other
    // people too (a browser passes on what it hears), so only that one counts.
    const sessions = new WeakMap();
    // Connection → the values its last live edits carried from that client id (`valuesIn`).
    const delivered = new WeakMap();
    // Document → rows waiting to be written, and the write that will take them.
    const queued = new Map();
    const writes = new Map();
    // One write after another: they land in order and take one database connection. Rows that arrive
    // while a document's write waits join it.
    let tail = Promise.resolve();

    // The table, made once. After a failure, or no answer in time, the next use tries again: two servers that start together can
    // both try to make it, and the database may be away.
    let made = null;
    const table = () => {
        made ??= within(
            tryWaitMs,
            // Asked for first, as in server.js: a login of its own may not create tables.
            pool.query(`SELECT to_regclass('${TABLE}') AS there`).then(({ rows }) => rows[0]?.there || pool.query(
                `CREATE TABLE IF NOT EXISTS ${TABLE} (
                    document_name VARCHAR(255) NOT NULL,
                    comment_id VARCHAR(${MAX_ID_CHARS}) NOT NULL,
                    thread_id VARCHAR(${MAX_ID_CHARS}) NOT NULL,
                    sent_by VARCHAR(${MAX_USER_CHARS}) NOT NULL,
                    words_by VARCHAR(${MAX_USER_CHARS}) NOT NULL,
                    words_hash VARCHAR(64) NOT NULL,
                    first_seen TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
                    PRIMARY KEY (document_name, comment_id)
                )`,
            )),
        ).catch((err) => {
            made = null;
            throw err;
        });
        return made;
    };

    // Rows are `{thread, sentBy, wordsBy, hash, there}`. The first sender stays, also nobody, and so does
    // a change by somebody else, also nobody. `there`: found in a document that was loaded, which says
    // nothing about a comment that is already recorded.
    const insert = async (documentName, rows) => {
        await table();
        const column = (key) => [...rows.values()].map((row) => row[key]);
        await pool.query(
            `INSERT INTO ${TABLE} (document_name, comment_id, thread_id, sent_by, words_by, words_hash)
             SELECT $1::text, c.id, c.thread, c.sent_by, c.words_by, c.hash
             FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
                 AS c(id, thread, sent_by, words_by, hash)
             ON CONFLICT (document_name, comment_id)
             DO UPDATE SET words_by = EXCLUDED.words_by, words_hash = EXCLUDED.words_hash
             WHERE ${TABLE}.sent_by <> '' AND ${TABLE}.words_by = ${TABLE}.sent_by
                 AND ${TABLE}.words_hash <> EXCLUDED.words_hash AND NOT $7::boolean`,
            [documentName, [...rows.keys()], column("thread"), column("sentBy"), column("wordsBy"), column("hash"), rows.there],
        );
    };

    const insertWithRetries = async (documentName, rows) => {
        for (const delayMs of [...retryDelaysMs, null]) {
            try {
                return await within(tryWaitMs, insert(documentName, rows));
            } catch (err) {
                if (delayMs === null) throw err;
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
        }
    };

    // `groups` holds what waits, in order: a comment is in a group once, so that the statement above
    // decides about each change of it.
    const write = (documentName, found, there) => {
        let groups = queued.get(documentName);
        if (!groups) {
            groups = [];
            queued.set(documentName, groups);
            const waiting = groups;
            tail = tail.then(async () => {
                queued.delete(documentName);
                try {
                    for (const rows of waiting) await insertWithRetries(documentName, rows);
                } catch (err) {
                    logger.error(`comment authors not recorded doc=${documentName}: ${err.message}`);
                }
            });
            const written = tail;
            writes.set(documentName, written);
            written.then(() => writes.get(documentName) === written && writes.delete(documentName));
        }
        for (const { id, ...row } of found) {
            let rows = groups.at(-1);
            if (!rows || rows.has(id) || rows.there !== there) {
                rows = Object.assign(new Map(), { there });
                groups.push(rows);
            }
            rows.set(id, row);
        }
    };

    // Writes started so far (a document's, or all), finished.
    const flush = (documentName) => (documentName === undefined ? tail : (writes.get(documentName) ?? Promise.resolve()));

    // Whether the person behind this change put this entry into the document with it.
    const brought = (entry, transaction, fromBrowser) => {
        if (!entry) return false;
        const { client, clock, value } = entry;
        if (clock < (transaction.beforeState.get(client) ?? 0)) return false;
        if (!fromBrowser) return client === transaction.doc.clientID;
        // `delivered` holds nothing from another client id than the connection's own.
        const sent = (delivered.get(transaction.origin) ?? []).filter((v) => v.client === client && v.clock === clock);
        return sent.length > 0 && sent.at(-1).print === print(value);
    };

    // What this change says about a comment it touched. A person who wrote the comment is its sender; one
    // who only wrote its words is not, and is trusted only with a comment that is recorded as theirs.
    const rowOf = (comment, transaction, origin) => {
        const words = wordsOf(comment);
        const row = { thread: "", sentBy: NOBODY, wordsBy: NOBODY, hash: words ? entryHash(words) : "" };
        if (!origin) return row;
        const fromBrowser = origin === "browser";
        const sender = userKey(fromBrowser ? transaction.origin.context?.userId : comment.get("userId"));
        if (!sender || sender.length > MAX_USER_CHARS || !brought(words, transaction, fromBrowser)) return row;
        row.wordsBy = sender;
        const thread = comment.parent?.parent?.get("id");
        if (isStorableId(thread) && brought(entryOf(comment, "id"), transaction, fromBrowser)) {
            Object.assign(row, { thread, sentBy: sender });
        }
        return row;
    };

    const record = (document, comments, toRow, { there = false } = {}) => {
        const found = [];
        for (const comment of comments) {
            const id = comment.get("id");
            if (!isStorableId(id)) continue;
            let row = { thread: "", sentBy: NOBODY, wordsBy: NOBODY, hash: "" };
            try {
                row = toRow(comment);
            } catch (err) {
                // What a client wrote cannot be read or hashed.
                logger.error(`comment author not recorded doc=${document.name}: ${err.message}`);
            }
            found.push({ id, ...row });
        }
        if (found.length) write(document.name, found, there);
    };

    // Finds the client id of a connection, from the first messages it sends.
    const sessionOf = (connection, message) => {
        const session = sessions.get(connection);
        if (session) {
            if (session.client === undefined) {
                session.client = null; // also when it cannot be read: only this message may name it
                session.client = clientNamed(message);
            }
        } else if (message.step === SYNC_STEP_1) {
            sessions.set(connection, {});
        }
        return sessions.get(connection)?.client ?? null;
    };

    // The words of each comment of `document` that can be confirmed, by the comment as `readThreads`
    // returned it.
    const confirmable = (documentName, sources) => {
        const hashes = new Map();
        for (const [comment, source] of sources) {
            try {
                const words = wordsOf(source);
                if (words) hashes.set(comment, entryHash(words));
            } catch (err) {
                logger.error(`comment not confirmed doc=${documentName}: ${err.message}`);
            }
        }
        return hashes;
    };

    const recordsOf = async (documentName) => {
        await flush(documentName);
        const { rows } = await pool.query(
            `SELECT comment_id, thread_id, sent_by, words_by, words_hash FROM ${TABLE}
             WHERE document_name = $1`,
            [documentName],
        );
        return new Map(rows.map((row) => [row.comment_id, row]));
    };

    return {
        flush,

        /** Make the table. Never throws: without it nothing is confirmed, and the next write tries again. */
        async ensureTable() {
            try {
                await table();
                logger.info(`${TABLE} table ready`);
            } catch (err) {
                logger.error(`${TABLE} table not made yet: ${err.message}`);
            }
        },

        /** Before the server stops: what waits is written, if the database answers in time. */
        async stop() {
            try {
                await within(stopWaitMs, flush());
            } catch (err) {
                logger.error(`comment authors not all recorded before the stop: ${err.message}`);
            }
        },

        /** Before a message from a connection is applied: note what it carries. */
        received(connection, message) {
            try {
                const read = parsed(message);
                const client = sessionOf(connection, read);
                if (client === null || read.step !== SYNC_UPDATE) return;
                const { structs } = Y.decodeUpdate(read.body.readVarUint8Array());
                const values = valuesIn(structs.filter(({ id }) => id.client === client));
                if (!values.length) return;
                delivered.set(connection, [...(delivered.get(connection) ?? []), ...values].slice(-MAX_DELIVERED));
            } catch (err) {
                // What cannot be read is not credited; Hocuspocus answers the message itself.
                logger.warn(`comment authors: message not read: ${err.message}`);
            }
        },

        /** Record what is in `document`, and what arrives in it from now on. A browser's change is its
         * connection's person's; the server's own thread writes are the person genos-api named in the
         * comment. */
        watch(document) {
            const threads = document.getMap(THREADS_ROOT);
            const there = [...threads.values()].flatMap(commentsOf).filter((comment) => comment instanceof Y.Map);
            record(document, there, (comment) => rowOf(comment), { there: true });
            threads.observeDeep((events, transaction) => {
                const origin =
                    transaction.origin instanceof Connection
                        ? "browser"
                        : transaction.origin === TRANSACTION_ORIGIN
                          ? "server"
                          : null;
                record(document, touchedComments(threads, events), (comment) => rowOf(comment, transaction, origin));
            });
        },

        /** Mark, in `threads` as `readThreads` returns them, each comment the record agrees with.
         * `sources` has the document's own entry of each comment. When the record cannot be read in
         * time, none is marked. */
        async confirm(documentName, threads, sources) {
            // Before anything is waited for: the document goes on changing.
            const hashes = confirmable(documentName, sources);
            if (hashes.size === 0) return threads;
            const seen = new Map();
            for (const { comments } of threads) {
                for (const { id } of comments) seen.set(id, (seen.get(id) ?? 0) + 1);
            }
            try {
                const records = await within(readWaitMs, recordsOf(documentName));
                for (const thread of threads) {
                    for (const comment of thread.comments) {
                        const known = records.get(comment.id);
                        const writer = userKey(comment.userId);
                        if (!known || comment.deleted || !writer || seen.get(comment.id) !== 1) continue;
                        if (known.thread_id !== thread.id) continue;
                        if (known.sent_by !== writer || known.words_by !== writer) continue;
                        if (known.words_hash === hashes.get(comment)) comment.confirmed = true;
                    }
                }
            } catch (err) {
                logger.error(`comment authors not read doc=${documentName}: ${err.message}`);
            }
            return threads;
        },

        /** The document is gone, so its records go. Never throws: what is left behind the daily sweep
         * removes (orphanSweep.js). */
        async forget(documentName) {
            try {
                await within(
                    readWaitMs,
                    flush(documentName).then(() => pool.query(`DELETE FROM ${TABLE} WHERE document_name = $1`, [documentName])),
                );
            } catch (err) {
                logger.error(`comment authors not removed doc=${documentName}: ${err.message}`);
            }
        },
    };
}
