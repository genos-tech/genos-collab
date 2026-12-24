// Who sent each comment, by this server's own record (MIP-3644).
//
// A comment inside a note or a task's text lives only in the shared document, which every client
// writes. This keeps, outside the document, who first sent each comment here, in which thread, and
// who last changed its words. `read-threads` marks a comment `confirmed` only when both are its
// `userId`, the thread is the one recorded, its words are the very entry recorded (the same place in
// the document's history, not only the same text), and no other comment has its id. Nothing in the
// document is ever changed for it.
//
// A browser is credited only with words that arrived in its own live edit, as they arrived: not with
// what it sends back when it reconnects, and not with what was waiting in the document for something
// else to arrive. A comment that arrives any other way, or was there when the document was loaded, is
// recorded too, as sent by nobody known, so it is credited to nobody later. The record is written as a
// comment arrives, not with the delayed store. Once somebody else has changed a comment's words it
// stays unconfirmed. Every doubt (no record, a failed write, words that changed unseen) leaves a
// comment unconfirmed.
//
// The editor does not depend on any of this: a table that cannot be made or reached costs
// confirmations, never an edit, a start or a stop.

import { createHash } from "node:crypto";
import { Connection, IncomingMessage, MessageType } from "@hocuspocus/server";
import * as Y from "yjs";

import { THREADS_ROOT } from "./serverOnlyMetadata.js";
import { TRANSACTION_ORIGIN } from "./threadsWrite.js";

export const TABLE = "yjs_comment_authors";
const MAX_ID_CHARS = 200;
const MAX_USER_CHARS = 64;
// y-protocols' sync sub-message for a live edit (not the answer to "what am I missing").
const SYNC_UPDATE = 2;
// How many of a connection's last values are remembered until their message is applied.
const MAX_DELIVERED = 1000;
// The sender of a comment that nobody can be credited with.
const NOBODY = "";
// Between the tries of one write, and how long a reader and a stop wait for the database.
const RETRY_DELAYS_MS = [1000, 4000];
const READ_WAIT_MS = 2000;
const STOP_WAIT_MS = 5000;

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

// The entry that holds a comment's words, `{client, clock, body}`, or null: a deleted comment has no
// words to vouch for, and only a plain value is one whole piece.
function wordsOf(comment) {
    if (!(comment instanceof Y.Map) || comment.get("deletedAt")) return null;
    const body = comment.get("body");
    if (body === undefined || body === null || body instanceof Y.AbstractType) return null;
    const item = comment._map.get("body");
    return { client: item.id.client, clock: item.id.clock + item.length - 1, body };
}

// What is recorded of the words: the text and the entry that holds it.
const entryHash = ({ client, clock, body }) => wordsHash([client, clock, body]);

const commentsOf = (thread) => {
    const comments = thread instanceof Y.Map ? thread.get("comments") : null;
    return comments instanceof Y.Array ? comments.toArray() : [];
};

// `{client, clock, hash}` of each value in a message that is a live edit and could be a comment's words
// (a list of blocks); none for any other message.
function liveValues(message) {
    const incoming = new IncomingMessage(message);
    incoming.readVarString(); // the document
    const type = incoming.readVarUint();
    if (type !== MessageType.Sync && type !== MessageType.SyncReply) return [];
    if (incoming.readVarUint() !== SYNC_UPDATE) return [];
    return Y.decodeUpdate(incoming.readVarUint8Array()).structs.flatMap(({ id, content }) =>
        content instanceof Y.ContentAny
            ? content.arr.flatMap((value, i) =>
                  Array.isArray(value) ? [{ client: id.client, clock: id.clock + i, hash: wordsHash(value) }] : [],
              )
            : [],
    );
}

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

export function commentAuthors({ pool, logger, retryDelaysMs = RETRY_DELAYS_MS, readWaitMs = READ_WAIT_MS, stopWaitMs = STOP_WAIT_MS }) {
    // Connection → the values its last live edits carried (`liveValues`).
    const delivered = new WeakMap();
    // Document → rows waiting to be written, and the write that will take them.
    const queued = new Map();
    const writes = new Map();
    // One write after another: they land in order and take one database connection, never the whole
    // pool. Rows that arrive while a document's write waits join it.
    let tail = Promise.resolve();

    // The table, made once. After a failure the next use tries again: two servers that start together can
    // both try to make it, and the database may be away.
    let made = null;
    const table = () => {
        made ??= pool
            .query(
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
            )
            .catch((err) => {
                made = null;
                throw err;
            });
        return made;
    };

    const insert = async (documentName, rows) => {
        await table();
        const column = (key) => [...rows.values()].map((row) => row[key]);
        await pool.query(
            `INSERT INTO ${TABLE} (document_name, comment_id, thread_id, sent_by, words_by, words_hash)
             SELECT $1::text, c.id, c.thread, c.sent_by, c.words_by, c.hash
             FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
                 AS c(id, thread, sent_by, words_by, hash)
             WHERE c.sent_by <> '' OR NOT EXISTS (
                 SELECT 1 FROM ${TABLE} t WHERE t.document_name = $1::text AND t.comment_id = c.id)
             ON CONFLICT (document_name, comment_id)
             DO UPDATE SET words_by = EXCLUDED.words_by, words_hash = EXCLUDED.words_hash
             WHERE ${TABLE}.words_hash <> EXCLUDED.words_hash AND ${TABLE}.words_by = ${TABLE}.sent_by
                 AND ${TABLE}.sent_by <> '' AND EXCLUDED.sent_by <> ''`,
            [documentName, [...rows.keys()], column("thread"), column("sentBy"), column("wordsBy"), column("hash")],
        );
    };

    const insertWithRetries = async (documentName, rows) => {
        for (const delayMs of [...retryDelaysMs, null]) {
            try {
                return await insert(documentName, rows);
            } catch (err) {
                if (delayMs === null) throw err;
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
        }
    };

    const write = (documentName, found) => {
        let rows = queued.get(documentName);
        if (!rows) {
            rows = new Map();
            queued.set(documentName, rows);
            const batch = rows;
            tail = tail.then(async () => {
                queued.delete(documentName);
                try {
                    await insertWithRetries(documentName, batch);
                } catch (err) {
                    logger.error(`comment authors not recorded doc=${documentName}: ${err.message}`);
                }
            });
            const written = tail;
            writes.set(documentName, written);
            written.then(() => writes.get(documentName) === written && writes.delete(documentName));
        }
        // As the statement does it: the first sender stays, also nobody, and so does a change by
        // somebody else.
        for (const { id, thread, sender, hash } of found) {
            const row = rows.get(id);
            if (!row) rows.set(id, { thread, sentBy: sender, wordsBy: sender, hash });
            else if (row.sentBy === NOBODY || sender === NOBODY) continue;
            else if (row.hash !== hash && row.wordsBy === row.sentBy) Object.assign(row, { wordsBy: sender, hash });
        }
    };

    // Writes started so far (a document's, or all), finished.
    const flush = (documentName) => (documentName === undefined ? tail : (writes.get(documentName) ?? Promise.resolve()));

    // Whether this change brought the words: the connection's own live edit, with these very words, or
    // the server's write.
    const brought = (words, transaction, fromBrowser) => {
        const { client, clock, body } = words;
        if (fromBrowser) {
            const values = delivered.get(transaction.origin) ?? [];
            const sent = values.filter((value) => value.client === client && value.clock === clock);
            return sent.length > 0 && sent.at(-1).hash === wordsHash(body);
        }
        return client === transaction.doc.clientID && clock >= (transaction.beforeState.get(client) ?? 0);
    };

    // Who can be credited with a comment this change touched, and what is recorded of its words; null
    // when nobody can.
    const credited = (comment, transaction, fromBrowser) => {
        const thread = comment.parent?.parent?.get("id");
        const sender = userKey(fromBrowser ? transaction.origin.context?.userId : comment.get("userId"));
        const words = wordsOf(comment);
        if (!isStorableId(thread) || !words || !sender || sender.length > MAX_USER_CHARS) return null;
        if (!brought(words, transaction, fromBrowser)) return null;
        return { thread, sender, hash: entryHash(words) };
    };

    // Record `comments`: each as `creditOf` says, or as sent by nobody known.
    const record = (document, comments, creditOf) => {
        const found = [];
        for (const comment of comments) {
            const id = comment.get("id");
            if (!isStorableId(id)) continue;
            let credit = null;
            try {
                credit = creditOf(comment);
            } catch (err) {
                // What a client wrote cannot be read or hashed.
                logger.error(`comment author not recorded doc=${document.name}: ${err.message}`);
            }
            found.push({ id, thread: "", sender: NOBODY, hash: "", ...credit });
        }
        if (found.length) write(document.name, found);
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

        /** Before a message from a connection is applied: note what a live edit carries. */
        received(connection, message) {
            try {
                const values = liveValues(message);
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
            record(document, there, () => null);
            threads.observeDeep((events, transaction) => {
                const fromBrowser = transaction.origin instanceof Connection;
                const byServer = transaction.origin === TRANSACTION_ORIGIN;
                record(document, touchedComments(threads, events), (comment) =>
                    fromBrowser || byServer ? credited(comment, transaction, fromBrowser) : null,
                );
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
