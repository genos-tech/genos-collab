// Delete ONE comment of a document: genos-api's way to carry out Genos support's answer to a report
// of a comment that lives in a note or in a task's text (MIP-3672).
//
// `POST /internal/documents/delete-comment { documentName, commentId }`
//   200 { ok: true, deleted: true }    it was there and is gone, also from the stored document
//   200 { ok: true, deleted: false }   no such comment: deleted before, or no such document
//   409                                more than one comment has this id: nothing was changed
//
// Who may ask for it is genos-api's check. Same token, audience and 503 / 405 rules as the other
// internal endpoints (see `bodyReplace.js`).
//
// The write is the editor's own `YjsThreadStore.deleteComment`, called as its Delete button calls it
// (a hard delete): the comment leaves the thread, and the thread goes with its last comment. The text
// of the document is not touched; a highlight without a thread is not drawn. An open editor gets it
// as a normal broadcast, through a Hocuspocus direct connection like every write here.
//
// The comment is looked for by its id alone, in the same transaction, the way `read-threads` shows
// it: that is what the report was made from. A browser writes these ids, so an id that two comments
// have names neither of them.

import * as Y from "yjs";
import { YjsThreadStore } from "@blocknote/core/yjs";
import { DefaultThreadStoreAuth } from "@blocknote/core/comments";
import { HttpError, readJson, verifyInternalToken } from "./bodyReplace.js";
import { readThreads } from "./threadsRead.js";
import { documentExists, respond, run } from "./threadsWrite.js";

export const DELETE_COMMENT_PATH = "/internal/documents/delete-comment";

const ALLOWED_DOCUMENT = /^(my-note|task-note|chat-note|task-body):[1-9][0-9]*$/;
const THREADS_ROOT = "threads";
// Not a pattern: a comment with an unusual id can be reported too. genos-api keeps at most 500.
const MAX_ID_CHARS = 500;
// The store asks who deletes; it is written nowhere.
const ACTOR = "genos-api";

const countOf = (doc, commentId) =>
    readThreads(doc).reduce((n, t) => n + t.comments.filter((c) => !c.deleted && c.id === commentId).length, 0);

// The key in the `threads` map of the thread that holds the comment. Not the thread's own `id` field.
const threadKeyOf = (threads, commentId) => {
    for (const [key, yThread] of threads.entries()) {
        const comments = yThread instanceof Y.Map && !yThread.get("deletedAt") ? yThread.get("comments") : null;
        if (!(comments instanceof Y.Array)) continue;
        for (const c of comments) if (c instanceof Y.Map && c.get("id") === commentId && !c.get("deletedAt")) return key;
    }
    return null;
};

/** Handle one delete-comment request. Never throws; returns the HTTP status and JSON body. */
export const handleDeleteComment = ({ request, instance, loadState, secret, logger }) =>
    respond("delete-comment", logger, async () => {
        if (!secret) throw new HttpError(503, "internal endpoint disabled");
        if (request.method !== "POST") throw new HttpError(405, "POST only");
        verifyInternalToken(request.headers.authorization, secret);
        const { documentName, commentId } = (await readJson(request)) || {};
        if (typeof documentName !== "string" || !ALLOWED_DOCUMENT.test(documentName)) {
            throw new HttpError(400, "documentName must be my-note:, task-note:, chat-note: or task-body:<id>");
        }
        if (typeof commentId !== "string" || !commentId || commentId.length > MAX_ID_CHARS) {
            throw new HttpError(400, "commentId is malformed");
        }
        // Deleting must never create a document.
        if (!(await documentExists(instance, loadState, documentName))) return { ok: true, deleted: false };

        const deleted = await run(instance, documentName, (doc) => {
            const found = countOf(doc, commentId);
            if (found === 0) return false;
            if (found > 1) throw new HttpError(409, "more than one comment has this id");
            const threads = doc.getMap(THREADS_ROOT);
            // Nothing inside it awaits: the write is made when it returns, and checked below.
            new YjsThreadStore(ACTOR, threads, new DefaultThreadStoreAuth(ACTOR, "editor"))
                .deleteComment({ threadId: threadKeyOf(threads, commentId), commentId })
                .catch(() => {});
            if (countOf(doc, commentId) !== 0) throw new Error("the comment was not deleted");
            return true;
        });
        logger.info(`delete-comment doc=${documentName} deleted=${deleted}`);
        return { ok: true, deleted };
    });
