// Server-side body replace: genos-api's half of a task-body or note-body
// write.
//
// A task body lives in TWO stores: Django's `TaskMaster.content` (what the
// agent / MCP `update_task` tool writes) and the Yjs doc this server
// persists as `task-body:<id>`. A note is the same, with its `body` and
// `my-note:<id>` / `task-note:<id>` (MIP-697). The editor seeds from `content` ONLY while
// the Yjs doc is empty, so once a task had been opened an API body write
// never reached it: the stale doc kept rendering, and the next keystroke
// autosaved the old body back over the new one (MIP-694).
//
// So genos-api calls `POST /internal/documents/replace-blocks` after it
// saves a body, and the new blocks are applied INTO the live doc here:
//
// - **Diffed, in place.** `blocksToYXmlFragment` onto the existing fragment
//   is y-prosemirror's `updateYFragment`, the routine an editor binding uses
//   for a local edit. Unchanged blocks are kept as-is (so comment anchors on
//   untouched text survive), and it is an ordinary Yjs update, so every open
//   editor receives it as a broadcast and every stale IndexedDB replica
//   converges on its next sync. Deleting the `yjs_documents` row instead
//   would wipe the comment threads (`doc.getMap("threads")`, same doc) and
//   not even hold: a replica would merge the old body straight back.
// - **Through Hocuspocus.** `openDirectConnection` loads the doc via the
//   Database extension (or reuses the in-memory one), and `transact` runs
//   the store hook immediately, so a 200 means the new body is persisted.
//
// Same fallback as the frontend's `applyNoteBodyToYjs`: the default schema
// is enough. Bodies from the API come from genos-api's `markdown_to_blocks`
// (paragraph / heading / lists / quote / codeBlock / divider / table, text
// and link inline content), and diff-deleting old nodes of the frontend's
// custom types (alert, mentions) is a pure Yjs op needing no schema.
//
// Auth: an HS256 JWT signed with the shared JWT_SECRET (genos-api's
// JWT_SECRET_KEY) and audience `INTERNAL_AUDIENCE`. User access tokens
// carry no `aud`, so jsonwebtoken rejects them here; and Django rejects
// this token as a client token (no `token_type`), so neither can stand in
// for the other.

import { BlockNoteEditor, BlockNoteSchema, defaultBlockSpecs, createCodeBlockSpec } from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import jwt from "jsonwebtoken";

export const REPLACE_BLOCKS_PATH = "/internal/documents/replace-blocks";
export const INTERNAL_AUDIENCE = "genos-collab-internal";
export const TRANSACTION_ORIGIN = "api-body-replace";

// Same fragment name every collaborative editor binds
// (genos-frontend `useCollaborativeBlockNote.ts`).
const FRAGMENT_NAME = "document-store";
// The docs genos-api writes a body into: a task body (`update_task`,
// MIP-694) and a personal or task note (`update_note`, MIP-697). Chat
// notes stay shut — nothing in genos-api writes their body.
const ALLOWED_DOCUMENT = /^(task-body|my-note|task-note):[1-9][0-9]*$/;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

// Schema holder only — never mounted. Mirrors the task editor's schema
// minus its custom blocks (see the header); codeBlock gets the same spec
// so a fenced block's `language` prop round-trips.
let schemaHolder = null;
const getSchemaHolder = () => {
    if (!schemaHolder) {
        // eslint-disable-next-line no-unused-vars
        const { audio, video, ...blockSpecs } = defaultBlockSpecs;
        schemaHolder = BlockNoteEditor.create({
            schema: BlockNoteSchema.create({
                blockSpecs: { ...blockSpecs, codeBlock: createCodeBlockSpec({}) },
            }),
        });
    }
    return schemaHolder;
};

/** Apply `blocks` to `doc`'s editor fragment as one diffed transaction. An
 * empty body becomes a single empty paragraph: the ProseMirror doc needs
 * at least one block (same rule as `applyNoteBodyToYjs`). */
export const applyBlocksToDoc = (doc, blocks) => {
    const replacement = Array.isArray(blocks) && blocks.length > 0 ? blocks : [{ type: "paragraph" }];
    doc.transact(() => {
        blocksToYXmlFragment(getSchemaHolder(), replacement, doc.getXmlFragment(FRAGMENT_NAME));
    }, TRANSACTION_ORIGIN);
};

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const verifyInternalToken = (header, secret) => {
    const match = /^Bearer (.+)$/.exec(header || "");
    if (!match) throw new HttpError(401, "missing bearer token");
    try {
        jwt.verify(match[1], secret, { algorithms: ["HS256"], audience: INTERNAL_AUDIENCE });
    } catch {
        throw new HttpError(401, "invalid token");
    }
};

const readJson = (request) =>
    new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        request.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new HttpError(413, "body too large"));
                request.destroy();
                return;
            }
            chunks.push(chunk);
        });
        request.on("end", () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
                reject(new HttpError(400, "invalid JSON"));
            }
        });
        request.on("error", reject);
    });

/** Handle one replace-blocks request end to end. Returns the HTTP status
 * and JSON body to send; never throws. `instance` is the Hocuspocus
 * server (anything with `openDirectConnection`). */
export async function handleReplaceBlocks({ request, instance, secret, logger }) {
    try {
        if (request.method !== "POST") throw new HttpError(405, "POST only");
        verifyInternalToken(request.headers.authorization, secret);
        const payload = await readJson(request);
        const { documentName, blocks } = payload || {};
        if (typeof documentName !== "string" || !ALLOWED_DOCUMENT.test(documentName)) {
            throw new HttpError(400, "documentName must be task-body:, my-note: or task-note:<id>");
        }
        if (!Array.isArray(blocks)) throw new HttpError(400, "blocks must be an array");

        const connection = await instance.openDirectConnection(documentName, { userId: "genos-api" });
        try {
            await connection.transact((doc) => applyBlocksToDoc(doc, blocks), TRANSACTION_ORIGIN);
        } finally {
            await connection.disconnect();
        }
        logger.info(`replaced blocks doc=${documentName} count=${blocks.length}`);
        return { status: 200, body: { ok: true } };
    } catch (err) {
        if (err instanceof HttpError) {
            logger.warn(`replace-blocks refused status=${err.status}: ${err.message}`);
            return { status: err.status, body: { error: err.message } };
        }
        logger.error("replace-blocks failed:", err);
        return { status: 500, body: { error: "replace failed" } };
    }
}
