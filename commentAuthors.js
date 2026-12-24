// Who sent each comment, by this server's own record (MIP-3644).
//
// A comment inside a note or a task's text lives only in the shared document, which every client
// writes. This keeps, outside the document, who first sent each comment here and who last changed its
// words. `read-threads` marks a comment `confirmed` only when both are its `userId` and the words are
// still the ones recorded. Nothing in the document is ever changed for it.
//
// The sender is not always the writer: after a restart a browser sends back what the server had not
// stored yet, other people's comments included. The record is written when a comment first arrives,
// not with the delayed store, so it still names the writer then. Every doubt (no record, a failed
// write, words that changed unseen) leaves a comment unconfirmed, never confirmed as another person's.

import { createHash } from "node:crypto";
import { Connection } from "@hocuspocus/server";
import * as Y from "yjs";

import { THREADS_ROOT } from "./serverOnlyMetadata.js";
import { TRANSACTION_ORIGIN } from "./threadsWrite.js";

export const TABLE = "yjs_comment_authors";
// Longer ids than the editor's are not recorded, so such a comment is never confirmed.
const MAX_ID_CHARS = 200;
const MAX_USER_CHARS = 64;

export const userKey = (id) => (typeof id === "string" ? id.toLowerCase().replaceAll("-", "") : "");

const sorted = (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
        : value;

export const wordsHash = (body) => createHash("sha256").update(JSON.stringify(body, sorted) ?? "").digest("hex");

const plain = (value) => (value instanceof Y.AbstractType ? value.toJSON() : value);

const commentsOf = (thread) => {
    const comments = thread instanceof Y.Map ? thread.get("comments") : null;
    return comments instanceof Y.Array ? comments.toArray() : [];
};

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
    // One write after another, so they land in the order the comments arrived: the first sender is
    // the first one here, and the writes take one database connection, never the whole pool.
    let tail = Promise.resolve();

    // `rows`: comment id → `[sender, hash]`, one statement for one change of a document.
    const write = (documentName, rows) => {
        const params = [documentName, [...rows.keys()], [...rows.values()].map(([s]) => s), [...rows.values()].map(([, h]) => h)];
        tail = tail
            .then(() =>
                pool.query(
                    `INSERT INTO ${TABLE} (document_name, comment_id, sent_by, words_by, words_hash)
                     SELECT $1, c.id, c.sender, c.sender, c.hash
                     FROM unnest($2::text[], $3::text[], $4::text[]) AS c(id, sender, hash)
                     ON CONFLICT (document_name, comment_id)
                     DO UPDATE SET words_by = EXCLUDED.sent_by, words_hash = EXCLUDED.words_hash
                     WHERE ${TABLE}.words_hash <> EXCLUDED.words_hash`,
                    params,
                ),
            )
            .catch((err) => logger.error(`comment authors not recorded doc=${documentName}: ${err.message}`));
    };

    // Writes started so far, finished.
    const flush = () => tail;

    // `[id, sender, hash]` of a comment that has words to record, or null.
    const entry = (comment, origin, fromBrowser) => {
        const id = comment.get("id");
        const body = plain(comment.get("body"));
        const sender = userKey(fromBrowser ? origin.context?.userId : comment.get("userId"));
        if (typeof id !== "string" || !id || id.length > MAX_ID_CHARS) return null;
        // A deleted comment has no words to vouch for.
        if (body === undefined || body === null || comment.get("deletedAt")) return null;
        if (!sender || sender.length > MAX_USER_CHARS) return null;
        return [id, sender, wordsHash(body)];
    };

    return {
        flush,

        async ensureTable() {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS ${TABLE} (
                    document_name VARCHAR(255) NOT NULL,
                    comment_id VARCHAR(${MAX_ID_CHARS}) NOT NULL,
                    sent_by VARCHAR(${MAX_USER_CHARS}) NOT NULL,
                    words_by VARCHAR(${MAX_USER_CHARS}) NOT NULL,
                    words_hash CHAR(64) NOT NULL,
                    first_seen TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
                    PRIMARY KEY (document_name, comment_id)
                );
            `);
        },

        /** Record what arrives in `document` from now on. A browser's change is its connection's
         * person's; the server's own thread writes are the person genos-api named in the comment. */
        watch(document) {
            const threads = document.getMap(THREADS_ROOT);
            threads.observeDeep((events, transaction) => {
                const { origin } = transaction;
                const fromBrowser = origin instanceof Connection;
                if (!fromBrowser && origin !== TRANSACTION_ORIGIN) return;
                const rows = new Map();
                for (const comment of touchedComments(threads, events)) {
                    try {
                        const found = entry(comment, origin, fromBrowser);
                        if (found) rows.set(found[0], found.slice(1));
                    } catch (err) {
                        // What a client wrote cannot be hashed: that comment is never confirmed.
                        logger.error(`comment author not recorded doc=${document.name}: ${err.message}`);
                    }
                }
                if (rows.size) write(document.name, rows);
            });
        },

        /** Mark, in `threads` as `readThreads` returns them, each comment the record agrees with.
         * When the record cannot be read, none is marked. */
        async confirm(documentName, threads) {
            try {
                await flush();
                const { rows } = await pool.query(
                    `SELECT comment_id, sent_by, words_by, words_hash FROM ${TABLE} WHERE document_name = $1`,
                    [documentName],
                );
                const records = new Map(rows.map((row) => [row.comment_id, row]));
                for (const thread of threads) {
                    for (const comment of thread.comments) {
                        const record = records.get(comment.id);
                        const writer = userKey(comment.userId);
                        if (!record || comment.deleted || !writer) continue;
                        if (record.sent_by !== writer || record.words_by !== writer) continue;
                        if (record.words_hash === wordsHash(comment.body)) comment.confirmed = true;
                    }
                }
            } catch (err) {
                logger.error(`comment authors not read doc=${documentName}: ${err.message}`);
            }
            return threads;
        },

        /** The document is gone, so its records go. */
        async forget(documentName) {
            await flush();
            await pool.query(`DELETE FROM ${TABLE} WHERE document_name = $1`, [documentName]);
        },
    };
}
