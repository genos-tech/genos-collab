// Server-side comment start: genos-api's way to open a NEW comment thread on a passage of a
// note (MIP-1644). Replying to and resolving one is `threadsWrite.js`.
//
// `POST /internal/documents/create-thread
//        { documentName, userId, text, anchorText, blockId?, occurrence?, metadata? }`
//
// A new thread is TWO writes, made in one Yjs transaction so an editor never sees one without the
// other:
//   1. the thread, in the `threads` Y.Map, by BlockNote's own `YjsThreadStore.createThread`, the
//      very call the editor's composer makes (ids, timestamps, empty reactions, the first comment);
//   2. a `comment` mark, `{ orphan: false, threadId }`, on the anchor text in the body.
//
// **The mark is encoded by the library that encodes it for the editor.** y-prosemirror stores a PM
// mark as a formatting attribute on a `Y.XmlText`; a mark that may overlap (the comment mark does:
// `excludes: ""`) is keyed `comment--<hash of the mark's JSON>`. The hash is not exported, so the key
// and value are produced by running a scratch ProseMirror node that carries the mark through
// `updateYFragment`, the function the editor's own sync plugin writes with, and copying the
// attribute it made onto the live text. Nothing here knows the hash function.
//
// **Nothing else in the doc is touched.** The anchor is found by walking the live doc read-only
// (`Y.XmlText.toDelta()`, never `yXmlFragmentToBlocks`, which deletes what its schema cannot map:
// see `blockEdit.js`), and the only change to the body is `XmlText.format`, which adds one attribute
// to a range of characters. No text is inserted, removed or moved.
//
// The anchor is plain text, matched exactly (case and spacing as written) inside ONE run of
// characters of ONE block: a mention, link chip or line break splits a run, so a passage that spans
// one is not found. It is refused, writing nothing, when:
//   - it is not found (`anchor_not_found`), or only inside a block that cannot carry a comment mark
//     (a code block, a math or diagram block: their schema allows no `comment` mark);
//   - it is found more than once and the caller named neither a `blockId` nor an `occurrence`
//     that picks one (`anchor_ambiguous`, with how many and where);
//   - `blockId` names no block (`block_not_found`) or `occurrence` is past the last match.
//
// Never creates a document; same token, audience and 503 / 405 rules as the other internal
// endpoints (see `bodyReplace.js`).

import * as Y from "yjs";
import { updateYFragment } from "y-prosemirror";
import { FRAGMENT_NAME, HttpError, INTERNAL_AUDIENCE, readJson, verifyInternalToken } from "./bodyReplace.js";
import { getReaderHolder } from "./blockEdit.js";
import { cleanMetadata, commentBodyFromText, documentExists, newStore, respond, run } from "./threadsWrite.js";

export const CREATE_THREAD_PATH = "/internal/documents/create-thread";
export { INTERNAL_AUDIENCE };

// Notes only, like the other thread endpoints: a task body's comments are the task's own comments.
const ALLOWED_DOCUMENT = /^(my-note|task-note|chat-note):[1-9][0-9]*$/;
const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const THREADS_ROOT = "threads";
const MAX_ANCHOR_CHARS = 500;
const MAX_OCCURRENCE = 1000;
// How many block ids an "ambiguous" answer lists: enough to pick one, not a dump of the note.
const MAX_LISTED_BLOCKS = 10;
const BLOCK_CONTAINER = "blockContainer";
const BLOCK_GROUP = "blockGroup";
// `comment`, or the overlapping form y-prosemirror writes, `comment--` + hash.
const COMMENT_MARK = /^comment(--[a-zA-Z0-9+/=]{8})?$/;

/** An "no" with a body of its own: a `code` the api turns into a sentence, and the facts it needs. */
class CreateRefused extends HttpError {
    constructor(status, code, message, facts = {}) {
        super(status, message);
        this.body = { error: message, code, ...facts };
    }
}

// ---- finding the anchor ---------------------------------------------------------------------

/** Can a text node whose parent is this PM node carry a `comment` mark? (`marks` unset = any mark;
 * a code, math or diagram block allows only `annotation`.) */
const allowsComment = (pmSchema, nodeName) => {
    const type = pmSchema.nodes[nodeName];
    if (!type) return false;
    const marks = type.spec.marks;
    return marks === undefined || marks === "_" || String(marks).split(/\s+/).includes("comment");
};

/** The characters of one run, with a placeholder for anything that is not text, so an index into the
 * string is an index into the `Y.XmlText`. */
const runText = (xmlText) =>
    xmlText
        .toDelta()
        .map((part) => (typeof part.insert === "string" ? part.insert : "￼"))
        .join("");

/** The text runs a block holds in its OWN content: not those of the blocks nested under it, which are
 * their own containers. `blocked` counts runs that hold text but cannot carry a comment. */
const ownRuns = (container, pmSchema) => {
    const runs = [];
    let blocked = 0;
    const walk = (node, parentName) => {
        if (node instanceof Y.XmlText) {
            if (allowsComment(pmSchema, parentName)) runs.push(node);
            else blocked += 1;
        } else if (node instanceof Y.XmlElement && node.nodeName !== BLOCK_GROUP) {
            node.forEach((child) => walk(child, node.nodeName));
        }
    };
    container.forEach((child) => walk(child, BLOCK_CONTAINER));
    return { runs, blocked };
};

/** Every block container, in document order, nested ones after their parent. */
const containers = (node, into = []) => {
    if (node instanceof Y.XmlElement && node.nodeName === BLOCK_CONTAINER) into.push(node);
    if (node instanceof Y.XmlElement || node instanceof Y.XmlFragment) node.forEach((child) => containers(child, into));
    return into;
};

/** Non-overlapping occurrences of `anchor` in one run, as character offsets. */
const offsetsIn = (text, anchor) => {
    const found = [];
    for (let at = text.indexOf(anchor); at !== -1; at = text.indexOf(anchor, at + anchor.length)) found.push(at);
    return found;
};

/**
 * Where `anchor` is in the doc: `{ matches: [{ blockId, xmlText, index }], blockedBlocks }` in document
 * order. `blockId` limits the search to that block's own text; a block id that is not in the doc is a
 * 404 `block_not_found`.
 */
export const findAnchor = (doc, anchor, blockId) => {
    const { pmSchema } = getReaderHolder();
    let blocks = containers(doc.getXmlFragment(FRAGMENT_NAME));
    if (blockId) {
        blocks = blocks.filter((c) => c.getAttribute("id") === blockId);
        if (blocks.length === 0) throw new CreateRefused(404, "block_not_found", "block not found");
    }
    const matches = [];
    let blockedBlocks = 0;
    for (const container of blocks) {
        const { runs, blocked } = ownRuns(container, pmSchema);
        let hit = false;
        for (const xmlText of runs) {
            for (const index of offsetsIn(runText(xmlText), anchor)) {
                matches.push({ blockId: container.getAttribute("id"), xmlText, index });
                hit = true;
            }
        }
        if (!hit && blocked > 0) {
            // Only worth saying when the text it holds could have been the anchor.
            const holds = container
                .toArray()
                .some((c) => c instanceof Y.XmlElement && c.nodeName !== BLOCK_GROUP && c.toString().includes(anchor));
            if (holds) blockedBlocks += 1;
        }
    }
    return { matches, blockedBlocks };
};

// ---- writing the mark -----------------------------------------------------------------------

/**
 * The formatting attribute(s) y-prosemirror writes for a `comment` mark on `threadId`, as
 * `{ [key]: attrs }`: made by encoding a scratch ProseMirror document that carries the mark, with the
 * same `updateYFragment` the editor's sync plugin uses, then reading the attribute back off the text.
 */
export const commentMarkAttributes = (threadId) => {
    const { pmSchema } = getReaderHolder();
    const mark = pmSchema.marks.comment.create({ orphan: false, threadId });
    const scratch = new Y.Doc();
    try {
        const fragment = scratch.getXmlFragment(FRAGMENT_NAME);
        const text = pmSchema.text("x", [mark]);
        const container = pmSchema.nodes.blockContainer.create({ id: "scratch" }, pmSchema.nodes.paragraph.create(null, text));
        const root = pmSchema.topNodeType.create(null, pmSchema.nodes.blockGroup.create(null, container));
        updateYFragment(scratch, fragment, root, { mapping: new Map(), isOMark: new Map() });
        const [encoded] = containers(fragment)
            .flatMap((c) => ownRuns(c, pmSchema).runs)
            .map((run) => run.toDelta()[0]?.attributes);
        const keys = Object.keys(encoded || {});
        if (keys.length !== 1 || !COMMENT_MARK.test(keys[0]) || encoded[keys[0]]?.threadId !== threadId) {
            throw new Error("the comment mark could not be encoded");
        }
        return encoded;
    } finally {
        scratch.destroy();
    }
};

/** Does the run carry the comment mark of `threadId` on exactly `[index, index + length)`? */
const markedExactly = (xmlText, threadId, index, length) => {
    let at = 0;
    let first = -1;
    let last = -1;
    for (const part of xmlText.toDelta()) {
        const size = typeof part.insert === "string" ? part.insert.length : 1;
        const marked = Object.entries(part.attributes || {}).some(
            ([name, value]) => COMMENT_MARK.test(name) && value && value.threadId === threadId,
        );
        if (marked) {
            if (first === -1) first = at;
            last = at + size;
        }
        at += size;
    }
    return first === index && last === index + length;
};

// ---- the write ------------------------------------------------------------------------------

const requestFields = async (request, secret) => {
    if (!secret) throw new HttpError(503, "internal endpoint disabled");
    if (request.method !== "POST") throw new HttpError(405, "POST only");
    verifyInternalToken(request.headers.authorization, secret);
    const payload = (await readJson(request)) || {};
    const { documentName, userId, anchorText, blockId, occurrence } = payload;
    if (typeof documentName !== "string" || !ALLOWED_DOCUMENT.test(documentName)) {
        throw new HttpError(400, "documentName must be my-note:, task-note: or chat-note:<id>");
    }
    if (typeof userId !== "string" || !USER_ID.test(userId)) throw new HttpError(400, "userId must be a user id");
    if (typeof anchorText !== "string" || anchorText.trim() === "") throw new HttpError(400, "anchorText is required");
    if (anchorText.length > MAX_ANCHOR_CHARS) throw new HttpError(400, `anchorText is longer than ${MAX_ANCHOR_CHARS} characters`);
    if (blockId != null && (typeof blockId !== "string" || !BLOCK_ID.test(blockId))) throw new HttpError(400, "blockId is malformed");
    if (occurrence != null && (!Number.isInteger(occurrence) || occurrence < 1 || occurrence > MAX_OCCURRENCE)) {
        throw new HttpError(400, `occurrence must be a whole number from 1 to ${MAX_OCCURRENCE}`);
    }
    return { payload, documentName, userId, anchorText, blockId: blockId ?? null, occurrence: occurrence ?? null };
};

/**
 * Open a thread on `anchorText`. Returns `{ ok, threadId, commentId, blockId, occurrence, matches }` or
 * throws (nothing written). All the checks come first; the two writes are one Yjs transaction.
 */
export const createThread = (doc, { userId, body, metadata, anchorText, blockId, occurrence }) => {
    const { matches, blockedBlocks } = findAnchor(doc, anchorText, blockId);
    if (matches.length === 0) {
        throw new CreateRefused(404, "anchor_not_found", "anchor text not found", { blockedBlocks });
    }
    if (occurrence == null && matches.length > 1) {
        const blockIds = [...new Set(matches.map((m) => m.blockId))];
        throw new CreateRefused(409, "anchor_ambiguous", "anchor text found more than once", {
            matches: matches.length,
            blockIds: blockIds.slice(0, MAX_LISTED_BLOCKS),
            blockCount: blockIds.length,
        });
    }
    if (occurrence != null && occurrence > matches.length) {
        throw new CreateRefused(400, "occurrence_out_of_range", `occurrence ${occurrence} but the text is found ${matches.length} time(s)`, {
            matches: matches.length,
        });
    }
    const chosen = matches[(occurrence ?? 1) - 1];
    // Fails here, with nothing written, if the mark cannot be encoded.
    commentMarkAttributes("probe");

    const threads = doc.getMap(THREADS_ROOT);
    const before = new Set(threads.keys());
    // The editor's own createThread. Nothing inside it awaits, so by the time it returns the write is
    // made; a failure would add nothing, which is checked below rather than trusted.
    newStore(doc, userId)
        .createThread({ initialComment: { body, metadata } })
        .catch(() => {});
    const added = [...threads.keys()].filter((key) => !before.has(key));
    if (added.length !== 1) throw new Error("the thread was not written");
    const threadId = added[0];

    chosen.xmlText.format(chosen.index, anchorText.length, commentMarkAttributes(threadId));
    if (!markedExactly(chosen.xmlText, threadId, chosen.index, anchorText.length)) {
        // A thread with no anchor would be a comment on nothing: take it back, in the same transaction.
        threads.delete(threadId);
        throw new Error("the comment mark was not written");
    }
    const comments = threads.get(threadId).get("comments");
    return {
        ok: true,
        threadId,
        commentId: comments.get(0).get("id"),
        blockId: chosen.blockId,
        occurrence: occurrence ?? 1,
        matches: matches.length,
    };
};

/** Handle one create-thread request. Never throws; returns the HTTP status and JSON body. A 404 whose
 * `code` is `no_document` means there is no doc: a note nobody opened has no threads to add to. */
export const handleCreateThread = ({ request, instance, loadState, secret, logger }) =>
    respond("create-thread", logger, async () => {
        const fields = await requestFields(request, secret);
        const body = commentBodyFromText(fields.payload.text);
        const metadata = cleanMetadata(fields.payload.metadata);
        if (!(await documentExists(instance, loadState, fields.documentName))) {
            throw new CreateRefused(404, "no_document", "document not found");
        }
        const result = await run(instance, fields.documentName, (doc) =>
            createThread(doc, { ...fields, body, metadata }),
        );
        logger.info(`created thread doc=${fields.documentName} thread=${result.threadId} block=${result.blockId}`);
        return result;
    });
