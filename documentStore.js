// The stored state of each document, read and written so that one process never
// erases what another saved (MIP-698).
//
// This server keeps each open document in memory and saves its whole state. Two
// processes on one database (more than one instance, or the old and the new one
// while a deploy hands over) would then overwrite each other's edits: last
// writer wins. So a save first looks at the row. If it is what this process last
// read or wrote, it is overwritten as before. If somebody else wrote it, their
// changes are applied to the live document first (which also shows them to the
// people connected here), and the merged state is saved.
//
// The row is compared, not merged, in the usual case on purpose: merging every
// save would keep text that was deleted, and grow the document.

import { createHash } from "node:crypto";
import * as Y from "yjs";

const SELECT = "SELECT data FROM yjs_documents WHERE document_name = $1";
const UPSERT = `INSERT INTO yjs_documents (document_name, data, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (document_name)
           DO UPDATE SET data = $2, updated_at = NOW()`;
// Held until the transaction ends: two writers of one document take turns, also
// before its row exists.
const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended($1, 698))";

const digest = (bytes) => createHash("sha256").update(bytes).digest("base64");

export function documentStore({ pool, logger }) {
    // Document name -> digest of the row as this process last saw it.
    const seen = new Map();

    return {
        async fetch({ documentName }) {
            const { rows } = await pool.query(SELECT, [documentName]);
            if (rows.length === 0) return null;
            seen.set(documentName, digest(rows[0].data));
            return new Uint8Array(rows[0].data);
        },

        async store({ documentName, state, document }) {
            const client = await pool.connect();
            let written = Buffer.from(state);
            let failed;
            try {
                await client.query("BEGIN");
                await client.query(LOCK, [documentName]);
                const { rows } = await client.query(SELECT, [documentName]);
                if (rows.length > 0 && digest(rows[0].data) !== seen.get(documentName)) {
                    try {
                        Y.applyUpdate(document, new Uint8Array(rows[0].data));
                        written = Buffer.from(Y.encodeStateAsUpdate(document));
                        logger?.info("document was also saved by another process: merged");
                    } catch (err) {
                        // A row that cannot be read would stop every later save.
                        logger?.error("stored document could not be merged, overwriting it:", err);
                    }
                }
                await client.query(UPSERT, [documentName, written]);
                await client.query("COMMIT");
                seen.set(documentName, digest(written));
            } catch (err) {
                failed = err;
                await client.query("ROLLBACK").catch(() => {});
                throw err;
            } finally {
                // A connection that failed is not handed to the next query.
                client.release(failed);
            }
        },

        /** The document left memory: the next load reads the row again. */
        forget(documentName) {
            seen.delete(documentName);
        },
    };
}
