// Server-side comment writes: genos-api's way to REPLY to and RESOLVE a comment
// thread on a note (MIP-1100). Creating a thread is `threadsCreate.js` (MIP-1644): that
// needs the anchor text found in the body and a `comment` mark written on it.
//
// `POST /internal/documents/reply-thread   { documentName, threadId, userId, text, metadata? }`
// `POST /internal/documents/resolve-thread { documentName, threadId, userId, mayResolveAny }`
//
// Both write into the note's live Yjs doc through a Hocuspocus direct
// connection, so an open editor receives the change as a normal broadcast (the
// same route as `replace-blocks`).
//
// **The shape is the editor's, because the editor's own code writes it.** The
// frontend builds `new YjsThreadStore(userId, doc.getMap("threads"), auth)` from
// `@blocknote/core/yjs` (genos-frontend `useCollaborativeBlockNote.ts`). This
// module builds the same store, on the same map, and calls its own `addComment`
// and `resolveThread`. Ids (lib0 uuid), millisecond timestamps, the empty
// `reactionsByUser`, the thread's `updatedAt` bump and the three resolve fields
// therefore cannot drift from what an editor writes, and an editor that has the
// thread open can reply to it, resolve it or un-resolve it afterwards.
//
// What this module adds, in the same transaction as the write (so what it
// checked is what it changed):
// - the thread exists and is not soft-deleted;
// - **who may resolve**: the thread's author (the first comment's `userId`, kept even
//   when that comment was soft-deleted) or, when genos-api says so
//   (`mayResolveAny`, true for the note's owner), anyone. This is NARROWER than
//   the editor: `DefaultThreadStoreAuth.canResolveThread` is `true`, so in the app
//   any commenter can resolve any thread. The narrower rule is Ken's choice for
//   an agent acting through an API key (MIP-1100). Whether the caller may touch
//   the note at all is genos-api's check, made before it calls here;
// - resolving an already-resolved thread changes nothing (`alreadyResolved`).
//
// A reply is plain text, one paragraph per non-empty line. The editors' comment
// schema is paragraph-only (genos-frontend `buildCommentSchema`), and a body
// with a block type the reader's schema lacks makes BlockNote reject the whole
// comment, so the body is built here with a paragraph-only headless editor
// whose `document` is the full block shape the comment composer stores
// (`newCommentEditor.document`).
//
// Neither endpoint creates a document: a note nobody has opened has no threads,
// and `openDirectConnection` would make an empty one. Same token, audience and
// 503 / 405 rules as `read-threads` (see `bodyReplace.js`).

import { BlockNoteEditor, BlockNoteSchema, defaultBlockSpecs } from "@blocknote/core";
import { YjsThreadStore } from "@blocknote/core/yjs";
import { DefaultThreadStoreAuth } from "@blocknote/core/comments";
import * as Y from "yjs";
import { HttpError, INTERNAL_AUDIENCE, readJson, verifyInternalToken } from "./bodyReplace.js";

export const REPLY_THREAD_PATH = "/internal/documents/reply-thread";
export const RESOLVE_THREAD_PATH = "/internal/documents/resolve-thread";
export { INTERNAL_AUDIENCE };

export const TRANSACTION_ORIGIN = "api-thread-write";

// Notes and task bodies (MIP-1863), like read-threads.
const ALLOWED_DOCUMENT = /^(my-note|task-note|chat-note|task-body):[1-9][0-9]*$/;
const THREADS_ROOT = "threads";
// A thread id is a lib0 uuid; the same shape the api accepts when it reads one.
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
// The id the editor writes as a comment's author, resolver: the user's UUID.
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT_CHARS = 8000;
const MAX_PARAGRAPHS = 50;
// The only `metadata` a reply may carry: how it arrived, reduced to what any reader of the note
// may know (the kind of credential, and a connected app's official family). Never a key's name
// or a connection id: the whole doc goes to every reader of the note.
const VIA_KINDS = new Set(["api_key", "oauth", "app", "agent"]);
// The api stamps only its known families; a pattern, not a list, so a new family there is not a 400 here.
const VIA_APP = /^[a-z0-9_-]{1,32}$/;

let commentEditor = null;
// A paragraph-only editor with the default inline content: the shape of
// genos-frontend `buildCommentSchema`, minus the chips this endpoint never writes.
const getCommentEditor = () => {
    if (!commentEditor) {
        commentEditor = BlockNoteEditor.create({
            schema: BlockNoteSchema.create({ blockSpecs: { paragraph: defaultBlockSpecs.paragraph } }),
        });
    }
    return commentEditor;
};

/** Plain text as a comment body: one paragraph per non-empty line, in the full
 * block shape the comment composer stores. Throws HttpError(400) for text with
 * nothing in it or too much. */
export const commentBodyFromText = (text) => {
    if (typeof text !== "string") throw new HttpError(400, "text must be a string");
    if (text.length > MAX_TEXT_CHARS) throw new HttpError(400, `text is longer than ${MAX_TEXT_CHARS} characters`);
    const lines = text
        .split(/\r\n|\r|\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (lines.length === 0) throw new HttpError(400, "text is empty");
    if (lines.length > MAX_PARAGRAPHS) throw new HttpError(400, `text has more than ${MAX_PARAGRAPHS} lines`);
    const editor = getCommentEditor();
    editor.replaceBlocks(
        editor.document,
        lines.map((line) => ({ type: "paragraph", content: [{ type: "text", text: line, styles: {} }] })),
    );
    // A copy: the editor is shared and the next call replaces its document.
    return JSON.parse(JSON.stringify(editor.document));
};

export const cleanMetadata = (metadata) => {
    if (metadata === undefined || metadata === null) return undefined;
    const via = metadata && typeof metadata === "object" ? metadata.via : null;
    const keys = metadata && typeof metadata === "object" ? Object.keys(metadata) : [];
    const viaKeys = via && typeof via === "object" ? Object.keys(via) : [];
    if (
        keys.length !== 1 ||
        keys[0] !== "via" ||
        !via ||
        typeof via !== "object" ||
        Array.isArray(via) ||
        !VIA_KINDS.has(via.kind) ||
        viaKeys.some((k) => k !== "kind" && k !== "app") ||
        ("app" in via && !(typeof via.app === "string" && VIA_APP.test(via.app)))
    ) {
        throw new HttpError(400, "metadata may only be {via: {kind, app?}}");
    }
    return { via: { kind: via.kind, ...("app" in via ? { app: via.app } : {}) } };
};

// The `via` a stored comment carries, for a reader: `{kind, app?}` or null. The shape the server
// writes (`cleanMetadata`), checked again on the way out, so a comment with anything else in its
// metadata (a doc stored before the browser strip, MIP-1752) reads as having none. Never throws.
export const readableVia = (metadata) => {
    try {
        return cleanMetadata(metadata)?.via ?? null;
    } catch {
        return null;
    }
};

const requestFields = async (request, secret) => {
    if (!secret) throw new HttpError(503, "internal endpoint disabled");
    if (request.method !== "POST") throw new HttpError(405, "POST only");
    verifyInternalToken(request.headers.authorization, secret);
    const payload = (await readJson(request)) || {};
    const { documentName, threadId, userId } = payload;
    if (typeof documentName !== "string" || !ALLOWED_DOCUMENT.test(documentName)) {
        throw new HttpError(400, "documentName must be my-note:, task-note:, chat-note: or task-body:<id>");
    }
    if (typeof threadId !== "string" || !THREAD_ID.test(threadId)) throw new HttpError(400, "threadId is malformed");
    if (typeof userId !== "string" || !USER_ID.test(userId)) throw new HttpError(400, "userId must be a user id");
    return { payload, documentName, threadId, userId };
};

// A document that exists, live or stored: writing must never create one.
export const documentExists = async (instance, loadState, documentName) => {
    if (instance.documents?.get(documentName)) return true;
    return Boolean(await loadState(documentName));
};

const liveThread = (doc, threadId) => {
    const yThread = doc.getMap(THREADS_ROOT).get(threadId);
    // Soft-deleted, or never a thread (anything but a Y.Map): it is not there for a reply.
    if (!(yThread instanceof Y.Map) || yThread.get("deletedAt")) throw new HttpError(404, "thread not found");
    return yThread;
};

// A browser writes the threads, so a list can hold what is no comment. The editor's store reads every
// entry as one and throws on the others, which made a reply or a resolve fail (MIP-3739).
const isComment = (entry) => {
    const reactions = entry instanceof Y.Map ? entry.get("reactionsByUser") : null;
    return reactions instanceof Y.Map && [...reactions.values()].every((reaction) => reaction instanceof Y.Map);
};
const commentList = (thread) => {
    const list = thread.get("comments");
    return list instanceof Y.Array ? list : null;
};
const commentsIn = (thread) => commentList(thread)?.toArray().filter(isComment) ?? [];

// The threads as the editor's store is given them: it reads only the comments, and it writes to the
// document itself, so nothing is taken out of a list.
const readableThreads = (threads) => ({
    doc: threads.doc,
    set: (id, thread) => threads.set(id, thread),
    get: (id) => {
        const thread = threads.get(id);
        if (!(thread instanceof Y.Map)) return thread;
        const comments = {
            map: (read) => commentsIn(thread).map((entry) => read(entry)),
            push: (entries) => commentList(thread).push(entries),
        };
        return {
            get: (key) => (key === "comments" ? comments : thread.get(key)),
            set: (key, value) => thread.set(key, value),
        };
    },
});

export const newStore = (doc, userId) =>
    new YjsThreadStore(userId, readableThreads(doc.getMap(THREADS_ROOT)), new DefaultThreadStoreAuth(userId, "comment"));

export const run = async (instance, documentName, write) => {
    const connection = await instance.openDirectConnection(documentName, { userId: "genos-api" });
    let outcome;
    try {
        await connection.transact((doc) => {
            doc.transact(() => {
                outcome = write(doc);
            }, TRANSACTION_ORIGIN);
        }, TRANSACTION_ORIGIN);
    } finally {
        await connection.disconnect();
    }
    return outcome;
};

export const respond = async (name, logger, work) => {
    try {
        return { status: 200, body: await work() };
    } catch (err) {
        if (err instanceof HttpError) {
            logger.warn(`${name} refused status=${err.status}: ${err.message}`);
            // An error may carry a body of its own (a `code` and the facts a caller can act on).
            return { status: err.status, body: err.body ?? { error: err.message } };
        }
        logger.error(`${name} failed:`, err);
        return { status: 500, body: { error: "write failed" } };
    }
};

/** Handle one reply-thread request. Never throws; returns the HTTP status and JSON body. */
export const handleReplyThread = ({ request, instance, loadState, secret, logger }) =>
    respond("reply-thread", logger, async () => {
        const { payload, documentName, threadId, userId } = await requestFields(request, secret);
        const body = commentBodyFromText(payload.text);
        const metadata = cleanMetadata(payload.metadata);
        if (!(await documentExists(instance, loadState, documentName))) throw new HttpError(404, "thread not found");

        const result = await run(instance, documentName, (doc) => {
            const yThread = liveThread(doc, threadId);
            const comments = commentList(yThread);
            // A thread without a list of comments has nowhere to put a reply.
            if (!comments) throw new HttpError(404, "thread not found");
            const before = comments.length;
            // The editor's own addComment: ids, times, reactions and the thread's updatedAt.
            // Nothing inside it awaits, so by the time it returns the write is made; a failure
            // would leave the count as it was, which is checked below rather than trusted.
            newStore(doc, userId)
                .addComment({ threadId, comment: { body, metadata } })
                .catch(() => {});
            if (comments.length !== before + 1) throw new Error("the reply was not written");
            return {
                ok: true,
                commentId: comments.get(before).get("id"),
                threadResolved: yThread.get("resolved") === true,
                commentCount: commentsIn(yThread).length,
            };
        });
        logger.info(`replied doc=${documentName} thread=${threadId}`);
        return result;
    });

/** Handle one resolve-thread request. */
export const handleResolveThread = ({ request, instance, loadState, secret, logger }) =>
    respond("resolve-thread", logger, async () => {
        const { payload, documentName, threadId, userId } = await requestFields(request, secret);
        if (typeof payload.mayResolveAny !== "boolean") throw new HttpError(400, "mayResolveAny must be true or false");
        if (!(await documentExists(instance, loadState, documentName))) throw new HttpError(404, "thread not found");

        return run(instance, documentName, (doc) => {
            const yThread = liveThread(doc, threadId);
            if (yThread.get("resolved") === true) {
                const by = yThread.get("resolvedBy");
                return { ok: true, resolved: true, alreadyResolved: true, resolvedBy: typeof by === "string" ? by : null };
            }
            // The first entry that names a writer, also one the editor's store could not read.
            const named = (entry) => entry instanceof Y.Map && typeof entry.get("userId") === "string";
            const author = commentList(yThread)?.toArray().find(named)?.get("userId") ?? null;
            if (!payload.mayResolveAny && author !== userId) {
                throw new HttpError(403, "only the thread's author or the note's owner can resolve it");
            }
            // The editor's own resolveThread: resolved, resolvedUpdatedAt, resolvedBy.
            newStore(doc, userId)
                .resolveThread({ threadId })
                .catch(() => {});
            if (yThread.get("resolved") !== true) throw new Error("the thread was not resolved");
            logger.info(`resolved doc=${documentName} thread=${threadId}`);
            return { ok: true, resolved: true, alreadyResolved: false, resolvedBy: userId };
        });
    });
