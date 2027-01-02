// Block-level note edits: genos-api's way to read a note's blocks and to change ONE of them (MIP-1646).
//
// `POST /internal/documents/read-blocks { documentName }`
//     -> { exists, blocks: [{ id, type, depth, parentId, text, hash, hasChildren }] }
// `POST /internal/documents/edit-block  { documentName, blockId, op, blocks?, baseBlockHash? }`
//     -> { ok, op, blockId, newBlockIds, blocks }
//
// where `op` is `replace` (the block and its children become `blocks`), `insert_after` (`blocks`
// become its next siblings), `insert_before` (its previous siblings, MIP-4248) or `delete`.
//
// **Why it runs here and not in genos-api.** The editor autosaves a note's `body` to the API after a
// pause, so the API's copy can lag what a person has just typed. An API-side splice would push the
// whole body back and could undo words typed seconds ago in OTHER blocks. Here the block is found,
// checked and replaced in the LIVE doc, inside one Yjs transaction: edits other people made before it
// are in what is read, and edits arriving after it merge as CRDT updates.
//
// **Surgical, at the Yjs level.** Only the target block's `blockContainer` is removed and/or inserted in
// the live tree, in one transaction. No other block is read back and rewritten, because that round trip
// is lossy: the headless schema has no `comment` mark, so reading blocks drops it and a whole-fragment
// diff would then DELETE the comment anchors (and any other mark the schema lacks) from blocks the edit
// never named. Left alone, every untouched block keeps its Yjs nodes and everything on them, comment
// anchors included, and open editors receive an ordinary update. A replaced block's FIRST new block keeps
// its id, so a link to the block (MIP-146) still opens it.
//
// Checks, all before anything is written (a refusal changes nothing):
// - the document exists: this never creates one (a note nobody has opened has none; the API then edits
//   its stored body itself, which is the truth for such a note);
// - the block id exists (404); `baseBlockHash`, when sent, still names the block as it is NOW (409);
// - the new blocks convert under the editors' schema, tried on a scratch doc first (400).
//
// Auth, 503 / 405 rules, document names and body limit: as `read-threads` and `reply-thread`.

import { blocksToYXmlFragment, yXmlFragmentToBlocks } from "@blocknote/core/yjs";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { CommentMark } from "@blocknote/core/comments";
import {
    FRAGMENT_NAME,
    HttpError,
    INTERNAL_AUDIENCE,
    createEditorSchema,
    getSchemaHolder,
    readJson,
    verifyInternalToken,
} from "./bodyReplace.js";
import { normalizeCodeBlockLanguages } from "./codeBlockLanguage.js";

export const READ_BLOCKS_PATH = "/internal/documents/read-blocks";
export const EDIT_BLOCK_PATH = "/internal/documents/edit-block";
export { INTERNAL_AUDIENCE };

export const TRANSACTION_ORIGIN = "api-block-edit";

// Notes only, like read-threads and the thread writes.
const ALLOWED_DOCUMENT = /^(my-note|task-note|chat-note):[1-9][0-9]*$/;
// BlockNote ids are uuids; accept the same safe shape the api accepts when it names one.
const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const OPS = ["replace", "insert_after", "insert_before", "delete"];
const MAX_NEW_BLOCKS = 200;
const MAX_TEXT_CHARS = 500;

// ---- reading -------------------------------------------------------------------------------

/** The inline text of one block's `content`: text runs, links' runs, table cells, and a readable
 * stand-in for the chips (which carry no text of their own). Only used to SHOW a block. */
export const inlineText = (content) => {
    if (content == null) return "";
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map(inlineText).join("");
    if (typeof content !== "object") return "";
    if (content.type === "tableContent") {
        return (content.rows || []).map((row) => (row.cells || []).map(inlineText).join(" | ")).join("\n");
    }
    if (typeof content.text === "string") return content.text;
    if (Array.isArray(content.content)) return inlineText(content.content);
    const p = content.props || {};
    switch (content.type) {
        case "math": // its source is a plain string, not a list of runs
            return typeof content.content === "string" ? content.content : "";
        case "mention":
            return `@${p.userName ?? ""}`;
        case "mentionGroup":
            return `@${p.groupName ?? ""}`;
        case "customEmoji":
            return `:${p.name ?? ""}:`;
        case "hashTask":
            return `#${p.displayId || p.title || ""}`;
        case "hashNote":
        case "hashChat":
        case "hashProject":
            return `#${p.title || p.chatName || p.projectName || ""}`;
        default:
            return "";
    }
};

const sortKeys = (value) => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((k) => [k, sortKeys(value[k])])
        );
    }
    return value;
};

/** 16 hex chars naming a block as the doc holds it: type, props, content and children, ids included. */
export const blockHash = (block) =>
    createHash("sha256").update(JSON.stringify(sortKeys(block))).digest("hex").slice(0, 16);

// The editors' schema PLUS the `comment` mark, for reading only. Without the mark the reader drops any
// text that carries one (the commented words read as empty). With it, a commented block reads in full and
// its hash is that of its text and style, comment mark included: adding a comment to a block does change
// the block's hash, which is the safe direction. Writing keeps using `getSchemaHolder()`.
let readerHolder = null;
export const getReaderHolder = () => {
    if (!readerHolder) {
        readerHolder = BlockNoteEditor.create({
            schema: createEditorSchema(),
            _tiptapOptions: { extensions: [CommentMark] },
        });
    }
    return readerHolder;
};

/**
 * The doc's blocks, as BlockNote's own reader returns them, read from a COPY of the doc.
 *
 * **Never read the live doc with `yXmlFragmentToBlocks`.** It goes through y-prosemirror, which DELETES
 * from the Yjs doc any text it cannot map onto the schema it is given, and the headless schema has no
 * `comment` mark: reading a doc with one wiped the commented text from the live doc (measured:
 * "Intro" became an empty paragraph). The reader above now knows that mark, so a commented block reads in
 * full; the copy stays as a second line of defence for any other mark or node a newer editor writes and
 * this schema has not heard of: that one costs the copy, never the live doc.
 */
export const readDocBlocks = (doc) => {
    const copy = new Y.Doc();
    try {
        Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
        return yXmlFragmentToBlocks(getReaderHolder(), copy.getXmlFragment(FRAGMENT_NAME));
    } finally {
        copy.destroy();
    }
};

/** Every block, children included, flat and in document order. */
export const summarizeBlocks = (blocks) => {
    const out = [];
    const walk = (list, depth, parentId) => {
        for (const block of list) {
            const text = inlineText(block.content).replace(/[ \t]+/g, " ").trim();
            out.push({
                id: block.id,
                type: block.type,
                depth,
                parentId,
                text: text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text,
                hash: blockHash(block),
                hasChildren: Array.isArray(block.children) && block.children.length > 0,
            });
            if (Array.isArray(block.children)) walk(block.children, depth + 1, block.id);
        }
    };
    walk(blocks, 0, null);
    return out;
};

// ---- editing -------------------------------------------------------------------------------

/** `{ list, index }` for the block with this id, searching children too; null when absent. */
export const findBlock = (blocks, blockId) => {
    for (let index = 0; index < blocks.length; index += 1) {
        if (blocks[index].id === blockId) return { list: blocks, index };
        if (Array.isArray(blocks[index].children)) {
            const hit = findBlock(blocks[index].children, blockId);
            if (hit) return hit;
        }
    }
    return null;
};

const stripIds = (blocks) =>
    blocks.map((block) => {
        const { id, ...rest } = block; // eslint-disable-line no-unused-vars
        return Array.isArray(rest.children) ? { ...rest, children: stripIds(rest.children) } : rest;
    });

const cleanNewBlocks = (op, raw) => {
    if (op === "delete") {
        if (raw != null && !(Array.isArray(raw) && raw.length === 0)) throw new HttpError(400, "delete takes no blocks");
        return [];
    }
    if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, `${op} needs at least one block`);
    if (raw.length > MAX_NEW_BLOCKS) throw new HttpError(400, `at most ${MAX_NEW_BLOCKS} blocks at a time`);
    for (const block of raw) {
        if (!block || typeof block !== "object" || typeof block.type !== "string") {
            throw new HttpError(400, "every block needs a type");
        }
    }
    return normalizeCodeBlockLanguages(stripIds(raw));
};

/** The new blocks as detached `blockContainer` elements, converted by BlockNote itself on a scratch doc
 * (so a block the schema cannot hold is a 400 with the live doc untouched, not an error halfway through a
 * write). Returned with the scratch doc, which owns them until `clone()` copies them out. */
const convertToContainers = (blocks) => {
    const scratch = new Y.Doc();
    try {
        const fragment = scratch.getXmlFragment(FRAGMENT_NAME);
        blocksToYXmlFragment(getSchemaHolder(), blocks, fragment);
        const group = fragment.get(0);
        return { scratch, containers: group.toArray() };
    } catch (err) {
        scratch.destroy();
        throw new HttpError(400, `the blocks do not fit the editor's schema: ${String(err?.message || err).slice(0, 200)}`);
    }
};

const BLOCK_CONTAINER = "blockContainer";
const BLOCK_GROUP = "blockGroup";

/** The live `blockContainer` element with this id, searched through children too. */
const findContainer = (node, blockId) => {
    if (node instanceof Y.XmlElement && node.nodeName === BLOCK_CONTAINER && node.getAttribute("id") === blockId) return node;
    if (node instanceof Y.XmlElement || node instanceof Y.XmlFragment) {
        for (const child of node.toArray()) {
            const hit = findContainer(child, blockId);
            if (hit) return hit;
        }
    }
    return null;
};

const containerIds = (node, into = []) => {
    if (node instanceof Y.XmlElement && node.nodeName === BLOCK_CONTAINER) into.push(node.getAttribute("id"));
    if (node instanceof Y.XmlElement || node instanceof Y.XmlFragment) node.forEach((child) => containerIds(child, into));
    return into;
};

/**
 * Change one block of `doc`'s live fragment. Throws HttpError (nothing written) or returns
 * `{ op, blockId, newBlockIds, blocks }`, `blocks` being the whole document after the edit.
 */
export const editBlock = (doc, { blockId, op, blocks: rawBlocks, baseBlockHash }) => {
    if (typeof blockId !== "string" || !BLOCK_ID.test(blockId)) throw new HttpError(400, "blockId is required");
    if (!OPS.includes(op)) throw new HttpError(400, `op must be one of ${OPS.join(", ")}`);
    if (baseBlockHash != null && (typeof baseBlockHash !== "string" || !/^[0-9a-f]{16}$/.test(baseBlockHash))) {
        throw new HttpError(400, "baseBlockHash must be the 16-character hash read-blocks returned");
    }
    const incoming = cleanNewBlocks(op, rawBlocks);

    const fragment = doc.getXmlFragment(FRAGMENT_NAME);
    const container = findContainer(fragment, blockId);
    if (!container) throw new HttpError(404, "block not found");
    if (baseBlockHash != null) {
        const hit = findBlock(readDocBlocks(doc), blockId);
        if (!hit || blockHash(hit.list[hit.index]) !== baseBlockHash) throw new HttpError(409, "the block changed since you read it");
    }

    const converted = op === "delete" ? null : convertToContainers(incoming);
    try {
        // Ids BlockNote gave the new blocks. On a replace the FIRST container takes the replaced block's id
        // (below), so the id it was converted with is not one the caller will ever see.
        const newIds = converted
            ? converted.containers.flatMap((c, i) => (op === "replace" && i === 0 ? containerIds(c).slice(1) : containerIds(c)))
            : [];
        doc.transact(() => {
            const group = container.parent;
            const index = group.toArray().indexOf(container);
            if (op === "replace" || op === "delete") group.delete(index, 1);
            if (converted) {
                const clones = converted.containers.map((c) => c.clone());
                // The replaced block's first successor keeps its id, so a link to the block still opens it.
                if (op === "replace") clones[0].setAttribute("id", blockId);
                group.insert(op === "insert_after" ? index + 1 : index, clones);
            } else if (group.length === 0) {
                // The doc (and a nested group) must keep at least one block: the top level gets an empty
                // paragraph (same rule as `applyBlocksToDoc`), a nested group that lost its last child goes.
                if (group.parent === fragment) {
                    const blank = convertToContainers([{ type: "paragraph" }]);
                    try {
                        group.insert(0, blank.containers.map((c) => c.clone()));
                    } finally {
                        blank.scratch.destroy();
                    }
                } else {
                    const owner = group.parent;
                    owner.delete(owner.toArray().indexOf(group), 1);
                }
            }
        }, TRANSACTION_ORIGIN);

        return { op, blockId, newBlockIds: newIds, blocks: readDocBlocks(doc) };
    } finally {
        converted?.scratch.destroy();
    }
};

// ---- HTTP ------------------------------------------------------------------------------------

const documentExists = async (instance, loadState, documentName) => {
    if (instance.documents?.get(documentName)) return true;
    return Boolean(await loadState(documentName));
};

const requestFields = async (request, secret) => {
    if (!secret) throw new HttpError(503, "internal endpoint disabled");
    if (request.method !== "POST") throw new HttpError(405, "POST only");
    verifyInternalToken(request.headers.authorization, secret);
    const payload = (await readJson(request)) || {};
    const { documentName } = payload;
    if (typeof documentName !== "string" || !ALLOWED_DOCUMENT.test(documentName)) {
        throw new HttpError(400, "documentName must be my-note:, task-note: or chat-note:<id>");
    }
    return { payload, documentName };
};

const respond = async (name, logger, work) => {
    try {
        return { status: 200, body: await work() };
    } catch (err) {
        if (err instanceof HttpError) {
            logger.warn(`${name} refused status=${err.status}: ${err.message}`);
            return { status: err.status, body: { error: err.message } };
        }
        logger.error(`${name} failed:`, err);
        return { status: 500, body: { error: "request failed" } };
    }
};

/** Handle one read-blocks request. Read-only; `exists: false` (with no blocks) when the doc was never
 * opened, which tells genos-api to read its own stored body instead. Never creates a document. */
export const handleReadBlocks = ({ request, instance, loadState, secret, logger }) =>
    respond("read-blocks", logger, async () => {
        const { documentName } = await requestFields(request, secret);
        const live = instance.documents?.get(documentName);
        if (live) return { exists: true, blocks: summarizeBlocks(readDocBlocks(live)) };
        const state = await loadState(documentName);
        if (!state) return { exists: false, blocks: [] };
        const doc = new Y.Doc();
        try {
            Y.applyUpdate(doc, state);
            return { exists: true, blocks: summarizeBlocks(readDocBlocks(doc)) };
        } finally {
            doc.destroy();
        }
    });

/** Handle one edit-block request. A 404 "document not found" means there is no doc to edit (genos-api
 * then edits its stored body); a 404 "block not found" means the id is not in the note. */
export const handleEditBlock = ({ request, instance, loadState, secret, logger }) =>
    respond("edit-block", logger, async () => {
        const { payload, documentName } = await requestFields(request, secret);
        if (!(await documentExists(instance, loadState, documentName))) throw new HttpError(404, "document not found");
        const connection = await instance.openDirectConnection(documentName, { userId: "genos-api" });
        let outcome;
        try {
            await connection.transact((doc) => {
                outcome = editBlock(doc, payload);
            }, TRANSACTION_ORIGIN);
        } finally {
            await connection.disconnect();
        }
        logger.info(`edited block doc=${documentName} op=${outcome.op} block=${outcome.blockId} new=${outcome.newBlockIds.length}`);
        return { ok: true, ...outcome };
    });
