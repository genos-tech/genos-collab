// Who sent each comment, by this server's own record (MIP-3644).
//
// A comment inside a note or a task's text lives only in the shared document, which every client
// writes. This keeps, outside the document, who first sent each comment here, in which thread, and
// who last changed its words. `read-threads` marks a comment `confirmed` only when both are its
// `userId`, the thread and the words are the ones recorded, and no other comment has its id. Nothing
// in the document is ever changed for it.
//
// A browser is credited only with words that arrived in its own live edit: not with what it sends
// back when it reconnects, and not with what was waiting in the document for something else to
// arrive. The record is written as a comment arrives, not with the delayed store. Once somebody else
// has changed a comment's words it stays unconfirmed. Every doubt (no record, a failed write, words
// that changed unseen) leaves a comment unconfirmed.

import { createHash } from "node:crypto";
import { Connection, IncomingMessage, MessageType } from "@hocuspocus/server";
import * as Y from "yjs";

import { THREADS_ROOT } from "./serverOnlyMetadata.js";
import { TRANSACTION_ORIGIN } from "./threadsWrite.js";

export const TABLE = "yjs_comment_authors";
// Longer ids than the editor's are not recorded, so such a comment is never confirmed.
const MAX_ID_CHARS = 200;
const MAX_USER_CHARS = 64;
// y-protocols' sync sub-message for a live edit (not the answer to "what am I missing").
const SYNC_UPDATE = 2;
// How many of a connection's last values are remembered until their message is applied.
const MAX_DELIVERED = 1000;

export const userKey = (id) => (typeof id === "string" ? id.toLowerCase().replaceAll("-", "") : "");

const sorted = (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
        : value;

export const wordsHash = (body) => createHash("sha256").update(JSON.stringify(body, sorted) ?? "").digest("hex");

const commentsOf = (thread) => {
    const comments = thread instanceof Y.Map ? thread.get("comments") : null;
    return comments instanceof Y.Array ? comments.toArray() : [];
};

// `[client, from, to]` of each value in a message that is a live edit; none for any other message.
function liveValues(message) {
    const incoming = new IncomingMessage(message);
    incoming.readVarString(); // the document
    const type = incoming.readVarUint();
    if (type !== MessageType.Sync && type !== MessageType.SyncReply) return [];
    if (incoming.readVarUint() !== SYNC_UPDATE) return [];
    return Y.decodeUpdate(incoming.readVarUint8Array())
        .structs.filter((struct) => struct.content instanceof Y.ContentAny)
        .map(({ id, length }) => [id.client, id.clock, id.clock + length]);
}

// The comments that `events` (a `threads` observeDeep batch) added or gave new words. The paths are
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
            const words = event.path.length > 3 ? event.path[3] === "body" : event.keysChanged?.has("body");
            if (words) add([comment]);
        }
    }
    return [...touched];
}

export function commentAuthors({ pool, logger }) {
    // Connection → the values its last live edits carried (`liveValues`).
    const delivered = new WeakMap();
    // Document → rows waiting to be written, and the write that will take them.
    const queued = new Map();
    const writes = new Map();
    // One write after another: they land in order and take one database connection, never the whole
    // pool. Rows that arrive while a document's write waits join it.
    let tail = Promise.resolve();

    const insert = (documentName, rows) => {
        const column = (key) => [...rows.values()].map((row) => row[key]);
        return pool.query(
            `INSERT INTO ${TABLE} (document_name, comment_id, thread_id, sent_by, words_by, words_hash)
             SELECT $1, c.id, c.thread, c.sent_by, c.words_by, c.hash
             FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
                 AS c(id, thread, sent_by, words_by, hash)
             ON CONFLICT (document_name, comment_id)
             DO UPDATE SET words_by = EXCLUDED.words_by, words_hash = EXCLUDED.words_hash
             WHERE ${TABLE}.words_hash <> EXCLUDED.words_hash AND ${TABLE}.words_by = ${TABLE}.sent_by`,
            [documentName, [...rows.keys()], column("thread"), column("sentBy"), column("wordsBy"), column("hash")],
        );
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
                    await insert(documentName, batch);
                } catch (err) {
                    logger.error(`comment authors not recorded doc=${documentName}: ${err.message}`);
                }
            });
            const written = tail;
            writes.set(documentName, written);
            written.then(() => writes.get(documentName) === written && writes.delete(documentName));
        }
        // As the statement does it: the first sender stays, and so does a change by somebody else.
        for (const { id, thread, sender, hash } of found) {
            const row = rows.get(id);
            if (!row) rows.set(id, { thread, sentBy: sender, wordsBy: sender, hash });
            else if (row.hash !== hash && row.wordsBy === row.sentBy) Object.assign(row, { wordsBy: sender, hash });
        }
    };

    // Writes started so far (a document's, or all), finished.
    const flush = (documentName) => (documentName === undefined ? tail : (writes.get(documentName) ?? Promise.resolve()));

    // Whether this change brought the words: the connection's own live edit, or the server's write.
    const brought = (item, transaction, fromBrowser) => {
        const { client, clock } = item.id;
        if (fromBrowser) {
            const values = delivered.get(transaction.origin) ?? [];
            return values.some(([c, from, to]) => c === client && clock >= from && clock < to);
        }
        return client === transaction.doc.clientID && clock >= (transaction.beforeState.get(client) ?? 0);
    };

    // What to record of a comment whose words this change brought, or null.
    const entry = (comment, transaction, fromBrowser) => {
        const id = comment.get("id");
        const body = comment.get("body");
        const thread = comment.parent?.parent?.get("id");
        const userId = fromBrowser ? transaction.origin.context?.userId : comment.get("userId");
        const sender = userKey(userId);
        if (typeof id !== "string" || !id || id.length > MAX_ID_CHARS) return null;
        if (typeof thread !== "string" || !thread || thread.length > MAX_ID_CHARS) return null;
        // A deleted comment has no words to vouch for, and only a plain value is one whole piece.
        if (body === undefined || body === null || body instanceof Y.AbstractType) return null;
        if (comment.get("deletedAt") || !sender || sender.length > MAX_USER_CHARS) return null;
        if (!brought(comment._map.get("body"), transaction, fromBrowser)) return null;
        return { id, thread, sender, hash: wordsHash(body) };
    };

    return {
        flush,

        async ensureTable() {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS ${TABLE} (
                    document_name VARCHAR(255) NOT NULL,
                    comment_id VARCHAR(${MAX_ID_CHARS}) NOT NULL,
                    thread_id VARCHAR(${MAX_ID_CHARS}) NOT NULL,
                    sent_by VARCHAR(${MAX_USER_CHARS}) NOT NULL,
                    words_by VARCHAR(${MAX_USER_CHARS}) NOT NULL,
                    words_hash CHAR(64) NOT NULL,
                    first_seen TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
                    PRIMARY KEY (document_name, comment_id)
                );
            `);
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

        /** Record what arrives in `document` from now on. A browser's change is its connection's
         * person's; the server's own thread writes are the person genos-api named in the comment. */
        watch(document) {
            const threads = document.getMap(THREADS_ROOT);
            threads.observeDeep((events, transaction) => {
                const fromBrowser = transaction.origin instanceof Connection;
                if (!fromBrowser && transaction.origin !== TRANSACTION_ORIGIN) return;
                const found = [];
                for (const comment of touchedComments(threads, events)) {
                    try {
                        const row = entry(comment, transaction, fromBrowser);
                        if (row) found.push(row);
                    } catch (err) {
                        // What a client wrote cannot be read or hashed: it is never confirmed.
                        logger.error(`comment author not recorded doc=${document.name}: ${err.message}`);
                    }
                }
                if (found.length) write(document.name, found);
            });
        },

        /** Mark, in `threads` as `readThreads` returns them, each comment the record agrees with.
         * When the record cannot be read, none is marked. */
        async confirm(documentName, threads) {
            try {
                await flush(documentName);
                const { rows } = await pool.query(
                    `SELECT comment_id, thread_id, sent_by, words_by, words_hash FROM ${TABLE}
                     WHERE document_name = $1`,
                    [documentName],
                );
                const records = new Map(rows.map((row) => [row.comment_id, row]));
                const seen = new Map();
                for (const { comments } of threads) {
                    for (const { id } of comments) seen.set(id, (seen.get(id) ?? 0) + 1);
                }
                for (const thread of threads) {
                    for (const comment of thread.comments) {
                        const record = records.get(comment.id);
                        const writer = userKey(comment.userId);
                        if (!record || comment.deleted || !writer || seen.get(comment.id) !== 1) continue;
                        if (record.thread_id !== thread.id) continue;
                        if (record.sent_by !== writer || record.words_by !== writer) continue;
                        try {
                            if (record.words_hash === wordsHash(comment.body)) comment.confirmed = true;
                        } catch (err) {
                            logger.error(`comment not confirmed doc=${documentName}: ${err.message}`);
                        }
                    }
                }
            } catch (err) {
                logger.error(`comment authors not read doc=${documentName}: ${err.message}`);
            }
            return threads;
        },

        /** The document is gone, so its records go. */
        async forget(documentName) {
            await flush(documentName);
            await pool.query(`DELETE FROM ${TABLE} WHERE document_name = $1`, [documentName]);
        },
    };
}
