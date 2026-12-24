// Server-side comment read: genos-api's way to see a note's comment threads
// (MIP-1064).
//
// A BlockNote comment lives in the note's Yjs doc, not in Postgres tables the
// API owns: the thread in the `threads` Y.Map (YjsThreadStore) and its anchor,
// a `comment` mark on the commented text. genos-api's `get_note` only ever read
// the note's `body` column, so a reviewer's comments on a note were invisible
// to Claude over MCP and to the in-app agent.
//
// `POST /internal/documents/read-threads { documentName }` answers with every
// thread: its comments (author id, times, the comment body as BlockNote blocks,
// for the API to turn into markdown, and `via` `{kind, app?}` when a server write
// stamped one, MIP-1759), resolved state, and the text it is anchored to. It is read-only and never creates a document: a note nobody has
// opened has no doc, and no threads.
//
// Auth is the replace-blocks token (same secret, same audience): this exposes
// what the doc holds, so it is as internal as the write.

import * as Y from "yjs";
import { HttpError, INTERNAL_AUDIENCE, readJson, verifyInternalToken } from "./bodyReplace.js";
import { readableVia } from "./threadsWrite.js";

export const READ_THREADS_PATH = "/internal/documents/read-threads";
export { INTERNAL_AUDIENCE };

// Notes and task bodies (MIP-1863): a task body is a Yjs doc too, `task-body:<id>`, with the same `threads` map.
const ALLOWED_DOCUMENT = /^(my-note|task-note|chat-note|task-body):[1-9][0-9]*$/;

const FRAGMENT_NAME = "document-store";
const THREADS_ROOT = "threads";
// `comment`, or the overlapping form y-prosemirror writes, `comment--` + hash.
const COMMENT_MARK = /^comment(--[a-zA-Z0-9+/=]{8})?$/;
const MAX_ANCHOR_CHARS = 300;

const iso = (ms) => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

// threadId -> the text its comment mark covers, in document order. A mark can
// span several runs and blocks, so the runs are joined, and capped: the anchor
// is there to say WHERE the comment sits, not to quote a paragraph.
const anchorTexts = (doc) => {
    const runs = new Map();
    const walk = (node) => {
        if (node instanceof Y.XmlText) {
            for (const part of node.toDelta()) {
                if (typeof part.insert !== "string") continue;
                for (const [name, attrs] of Object.entries(part.attributes || {})) {
                    if (!COMMENT_MARK.test(name) || !attrs || typeof attrs.threadId !== "string") continue;
                    if (!runs.has(attrs.threadId)) runs.set(attrs.threadId, []);
                    runs.get(attrs.threadId).push(part.insert);
                }
            }
        } else if (node instanceof Y.XmlElement || node instanceof Y.XmlFragment) {
            node.forEach(walk);
        }
    };
    walk(doc.getXmlFragment(FRAGMENT_NAME));
    const anchors = new Map();
    for (const [threadId, parts] of runs) {
        const text = parts.join("").replace(/\s+/g, " ").trim();
        anchors.set(threadId, text.length > MAX_ANCHOR_CHARS ? `${text.slice(0, MAX_ANCHOR_CHARS)}…` : text);
    }
    return anchors;
};

// A thread and a comment are maps. Browsers write them, so anything else can be there: it is no comment
// and no thread, and it must not take the others down with it (MIP-3686).
const isEntry = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** The doc's comment threads, oldest first. Deleted comments keep their slot
 * with no body; a soft-deleted thread is left out, and so is what is not a thread or a comment.
 * `sources`, when given, is filled with each returned comment's own entry in the document. */
export const readThreads = (doc, sources = new Map()) => {
    const anchors = anchorTexts(doc);
    const threads = [];
    for (const entry of doc.getMap(THREADS_ROOT).values()) {
        const raw = entry instanceof Y.AbstractType ? entry.toJSON() : entry;
        const list = entry instanceof Y.Map ? entry.get("comments") : null;
        const entries = list instanceof Y.Array ? list.toArray() : [];
        if (!isEntry(raw) || typeof raw.id !== "string" || raw.deletedAt) continue;
        threads.push({
            id: raw.id,
            resolved: raw.resolved === true,
            resolvedBy: typeof raw.resolvedBy === "string" ? raw.resolvedBy : null,
            resolvedAt: raw.resolved === true ? iso(raw.resolvedUpdatedAt) : null,
            createdAt: iso(raw.createdAt),
            anchorText: anchors.get(raw.id) ?? null,
            comments: (Array.isArray(raw.comments) ? raw.comments : []).flatMap((c, i) => {
                if (!isEntry(c)) return [];
                // How a comment arrived (`{kind, app?}`, MIP-1759): only when the server wrote it.
                const via = c.deletedAt ? null : readableVia(c.metadata);
                const comment = {
                    id: c.id,
                    userId: typeof c.userId === "string" ? c.userId : null,
                    createdAt: iso(c.createdAt),
                    updatedAt: iso(c.updatedAt),
                    deleted: Boolean(c.deletedAt),
                    body: c.deletedAt ? null : (c.body ?? null),
                    ...(via ? { via } : {}),
                };
                sources.set(comment, entries[i]);
                return [comment];
            }),
        });
    }
    return threads.sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
};

/** Handle one read-threads request. Never throws; returns the HTTP status and
 * JSON body. `instance` is the Hocuspocus server: a doc somebody has open is
 * read from memory (it may hold changes not yet stored); otherwise
 * `loadState(documentName)` reads the stored state, or null when there is none.
 * Neither path creates a document or writes. */
export async function handleReadThreads({ request, instance, loadState, secret, logger, authors }) {
    // Each comment whose writer the server's own record confirms says so (commentAuthors.js).
    const answer = async (doc) => {
        const sources = new Map();
        const threads = readThreads(doc, sources);
        return { status: 200, body: { threads: authors ? await authors.confirm(documentName, threads, sources) : threads } };
    };
    let documentName;
    try {
        if (!secret) throw new HttpError(503, "internal endpoint disabled");
        if (request.method !== "POST") throw new HttpError(405, "POST only");
        verifyInternalToken(request.headers.authorization, secret);
        const payload = await readJson(request);
        documentName = payload?.documentName;
        if (typeof documentName !== "string" || !ALLOWED_DOCUMENT.test(documentName)) {
            throw new HttpError(400, "documentName must be my-note:, task-note:, chat-note: or task-body:<id>");
        }

        const live = instance.documents?.get(documentName);
        if (live) return await answer(live);

        const state = await loadState(documentName);
        if (!state) return { status: 200, body: { threads: [] } };
        const doc = new Y.Doc();
        try {
            Y.applyUpdate(doc, state);
            return await answer(doc);
        } finally {
            doc.destroy();
        }
    } catch (err) {
        if (err instanceof HttpError) {
            logger.warn(`read-threads refused status=${err.status}: ${err.message}`);
            return { status: err.status, body: { error: err.message } };
        }
        logger.error("read-threads failed:", err);
        return { status: 500, body: { error: "read failed" } };
    }
}
