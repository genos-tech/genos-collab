// Delete ONE comment of a document: genos-api's way to carry out Genos support's answer to a report
// of a comment that lives in a note or in a task's text (MIP-3672).
//
// `POST /internal/documents/delete-comment { documentName, commentId, userId }`
//   200 { ok: true, deleted: true }    it was there and is gone, also from the stored document
//   200 { ok: true, deleted: false }   no such comment: deleted before, or no such document
//   409                                the comment with this id is not the one meant: nothing changed
//
// Who may ask for it is genos-api's check. Same token, audience and 503 / 405 rules as the other
// internal endpoints (see `bodyReplace.js`).
//
// It leaves what the editor's Delete button leaves (`YjsThreadStore.deleteComment`, a hard delete): the
// comment leaves the thread, and the thread goes with its last comment. The text of the document is not
// touched; a highlight without a thread is not drawn. An open editor gets it as a normal broadcast,
// through a Hocuspocus direct connection like every write here.
//
// The threads are written by browsers, so this does not call the editor's store, which expects them to
// be well formed. It looks at every comment that can still be read, whatever else is in its thread, and
// removes that very entry. `userId` is the author the document named when genos-api read the comment
// (null when it was not a user id): an id that now belongs to somebody else's comment deletes nothing.

import * as Y from "yjs";
import { HttpError, readJson, verifyInternalToken } from "./bodyReplace.js";
import { documentExists, respond, run } from "./threadsWrite.js";

export const DELETE_COMMENT_PATH = "/internal/documents/delete-comment";

const ALLOWED_DOCUMENT = /^(my-note|task-note|chat-note|task-body):[1-9][0-9]*$/;
const THREADS_ROOT = "threads";
// Not a pattern: a comment with an unusual id can be reported too. genos-api keeps at most 500.
const MAX_ID_CHARS = 500;

// A user id as genos-api reads one: any spelling of a UUID. Null for anything else.
const userIdOf = (value) => {
    const hex = typeof value === "string" ? value.replace(/urn:|uuid:|[{}-]/g, "").toLowerCase() : "";
    return /^[0-9a-f]{32}$/.test(hex) ? hex : null;
};

// Whether a reader can still see the comment. A deleted one keeps a slot, without a body.
const isThere = (comment) =>
    Boolean(comment) && typeof comment === "object" && (!comment.deletedAt || Boolean(comment.body));

// Every comment with this id that is there: `[{ key, index, comment }]`, in any thread.
const findComments = (threads, commentId) =>
    Object.entries(threads.toJSON()).flatMap(([key, thread]) =>
        (Array.isArray(thread?.comments) ? thread.comments : [])
            .map((comment, index) => ({ key, index, comment }))
            .filter(({ comment }) => isThere(comment) && comment.id === commentId),
    );

// Take entry `index` out of thread `key`, and the thread with its last comment.
const removeEntry = (threads, { key, index }) => {
    const yThread = threads.get(key);
    const comments = yThread instanceof Y.Map ? yThread.get("comments") : null;
    if (!(comments instanceof Y.Array)) throw new HttpError(409, "this thread cannot be changed");
    comments.delete(index);
    if (comments.toJSON().some(isThere)) yThread.set("updatedAt", Date.now());
    else threads.delete(key);
};

/** Handle one delete-comment request. Never throws; returns the HTTP status and JSON body. */
export const handleDeleteComment = ({ request, instance, loadState, secret, logger }) =>
    respond("delete-comment", logger, async () => {
        if (!secret) throw new HttpError(503, "internal endpoint disabled");
        if (request.method !== "POST") throw new HttpError(405, "POST only");
        verifyInternalToken(request.headers.authorization, secret);
        const { documentName, commentId, userId } = (await readJson(request)) || {};
        if (typeof documentName !== "string" || !ALLOWED_DOCUMENT.test(documentName)) {
            throw new HttpError(400, "documentName must be my-note:, task-note:, chat-note: or task-body:<id>");
        }
        if (typeof commentId !== "string" || !commentId || commentId.length > MAX_ID_CHARS) {
            throw new HttpError(400, "commentId is malformed");
        }
        if (userId !== null && userIdOf(userId) === null) throw new HttpError(400, "userId must be a user id or null");
        // Deleting must never create a document.
        if (!(await documentExists(instance, loadState, documentName))) return { ok: true, deleted: false };

        const deleted = await run(instance, documentName, (doc) => {
            const threads = doc.getMap(THREADS_ROOT);
            const found = findComments(threads, commentId);
            if (found.length === 0) return false;
            // Two with the same id and author are copies of one comment: both go. From the last one, so
            // that the indexes of the others stay true.
            const meant = found.filter(({ comment }) => userIdOf(comment.userId) === userIdOf(userId));
            if (meant.length === 0) throw new HttpError(409, "the comment with this id is by somebody else");
            for (const entry of meant.reverse()) removeEntry(threads, entry);
            return true;
        });
        logger.info(`delete-comment doc=${documentName} deleted=${deleted}`);
        return { ok: true, deleted };
    });
