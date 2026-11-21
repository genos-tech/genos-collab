// `POST /internal/documents/forget { documentName }`: genos-api asks collab to delete the stored
// collaborative document of an object it has just force-deleted (MIP-1584). The note, the task
// body and the comment threads that live only in the document are otherwise kept until the
// orphan sweep (`npm run sweep:orphans`, 30 day grace, run by hand).
//
// Same token, audience and 503 / 405 rules as the other internal endpoints (`bodyReplace.js`).
//
// Safety: it only deletes a document whose PARENT ROW IS GONE (the same `FAMILIES` lookup the
// sweep uses), so a bad or forged call cannot erase a live note, and a failed lookup answers 500,
// never "gone". A task that was emptied but kept its row (its number is the project's highest) is
// refused with 409 and left to the sweep.
//
// Order matters: open editors are closed and the document is unloaded FIRST, because unloading
// stores the state, and only then is the row deleted. Deleting first would let the unload write it
// back.

import { HttpError, INTERNAL_AUDIENCE, readJson, verifyInternalToken } from "./bodyReplace.js";
import { FAMILIES, parseDocumentName } from "./orphanSweep.js";

export const FORGET_DOCUMENT_PATH = "/internal/documents/forget";
export { INTERNAL_AUDIENCE };

/** @returns {Promise<{status:number, body:object}>} never throws */
export const handleForgetDocument = async ({ request, instance, pool, secret, logger }) => {
    try {
        if (!secret) return { status: 503, body: { error: "internal endpoint disabled" } };
        if (request.method !== "POST") return { status: 405, body: { error: "method not allowed" } };
        verifyInternalToken(request.headers.authorization, secret);
        const payload = await readJson(request);
        const parsed = parseDocumentName(payload?.documentName);
        if (!parsed) throw new HttpError(400, "bad document name");
        const documentName = payload.documentName;
        const { table, idColumn } = FAMILIES[parsed.family];

        const parent = await pool.query(`SELECT 1 FROM ${table} WHERE ${idColumn} = $1::bigint LIMIT 1`, [parsed.id]);
        if (parent.rows.length > 0) throw new HttpError(409, "parent still exists");

        instance.closeConnections(documentName);
        const open = instance.documents.get(documentName);
        if (open) await instance.unloadDocument(open);
        const result = await pool.query("DELETE FROM yjs_documents WHERE document_name = $1", [documentName]);
        logger.info(`forget-document family=${parsed.family} deleted=${result.rowCount}`);
        return { status: 200, body: { deleted: result.rowCount } };
    } catch (err) {
        if (err instanceof HttpError) {
            logger.warn(`forget-document refused status=${err.status}: ${err.message}`);
            return { status: err.status, body: { error: err.message } };
        }
        logger.error("forget-document failed:", err);
        return { status: 500, body: { error: "forget failed" } };
    }
};
