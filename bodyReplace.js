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
// The schema is what the collaborative editors register: the default blocks
// (minus audio / video, which the editors drop), the code block, the
// frontend's inline chips, its `alert` block and the free `@blocknote/math-block`
// and `@blocknote/diagram-block` types (`mathBlock`, `diagram`, inline `math`). It has to cover everything
// an editor can SAVE, not only what genos-api's own `markdown_to_blocks`
// writes (paragraph / heading / lists / quote / codeBlock / divider / table,
// plus `@` / `#` chips since MIP-708): api also pushes a stored body that an
// editor wrote, such as an older version of a note being restored, and that
// can hold an `alert`. Converting a block whose type the schema lacks throws
// (an unknown inline type: "node type mention not found in schema"; an
// unknown block type: a TypeError from the block conversion), the push
// fails, and the open editor keeps the old text. So every block and chip the editors can
// render is declared here, with the same type name, props, defaults and
// content kind. It must stay in step with the editors' `BlockNoteSchema.create`
// calls (genos-frontend `bnTaskPreview.tsx`, `bnMyNoteEditor.tsx`,
// `bnTaskNoteEditor.tsx`, `bnChatNoteEditor.tsx`): a block or inline type
// added there has to be added here before it can be restored. A type the
// editors do not have still fails, on purpose.
//
// Auth: an HS256 JWT signed with COLLAB_INTERNAL_SECRET (the same value as
// genos-api's) and audience `INTERNAL_AUDIENCE`. That secret signs nothing
// else (MIP-621): it used to be the user-token key, so this server's copy
// of that key was also what let the api in. User access tokens carry no
// `aud`, so jsonwebtoken rejects them here; and Django rejects this token as
// a client token (no `token_type`), so neither can stand in for the other.
// No secret configured means the endpoint is off (503).

import {
    BlockNoteEditor,
    BlockNoteSchema,
    createBlockSpec,
    createCodeBlockSpec,
    createInlineContentSpec,
    defaultBlockSpecs,
    defaultInlineContentSpecs,
    defaultProps,
} from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import jwt from "jsonwebtoken";
import { normalizeCodeBlockLanguages } from "./codeBlockLanguage.js";

export const REPLACE_BLOCKS_PATH = "/internal/documents/replace-blocks";
export const INTERNAL_AUDIENCE = "genos-collab-internal";
export const TRANSACTION_ORIGIN = "api-body-replace";

// Same fragment name every collaborative editor binds
// (genos-frontend `useCollaborativeBlockNote.ts`).
export const FRAGMENT_NAME = "document-store";
// The docs genos-api writes a body into: a task body (`update_task`,
// MIP-694) and a personal, task or chat note (`update_note`, MIP-697,
// MIP-749).
const ALLOWED_DOCUMENT = /^(task-body|my-note|task-note|chat-note):[1-9][0-9]*$/;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

// The frontend's inline chips, by type and prop defaults (genos-frontend
// `Mention.tsx`, `CustomEmoji.tsx`, `HashMention.tsx`). Every prop is a
// string, and only the prop NAMES matter for conversion: a prop missing
// from the schema is dropped from the doc, so a new prop on a frontend chip
// has to be added here too. The render is never called (nothing mounts the
// holder), but BlockNote requires one.
const INLINE_CHIPS = {
    mention: { userName: "N/A", userId: "N/A" },
    mentionGroup: { groupName: "", groupId: "0", memberCount: "0" },
    customEmoji: { name: "", url: "" },
    hashTask: { projectId: "", taskId: "", displayId: "", title: "", labelMode: "" },
    hashNote: {
        noteKind: "my",
        noteId: "",
        title: "",
        projectId: "",
        taskId: "",
        chatType: "",
        chatId: "",
        threadId: "0",
    },
    hashChat: { chatId: "", chatName: "" },
    hashProject: { projectId: "", projectName: "" },
};

const inlineChipSpecs = () =>
    Object.fromEntries(
        Object.entries(INLINE_CHIPS).map(([type, defaults]) => [
            type,
            createInlineContentSpec(
                {
                    type,
                    propSchema: Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, { default: v }])),
                    content: "none",
                },
                { render: () => ({ dom: document.createElement("span") }) }
            ),
        ])
    );

// The editors' `alert` block (genos-frontend `sub/Alert.tsx`), by the same
// type, props and content kind. `textAlignment` and `textColor` are the
// default-prop definitions the editor spreads in, and `type` carries the same
// default and value list. The frontend sets no `meta`, so neither do we.
// Only the prop NAMES, the defaults and `content: "inline"` matter for
// conversion; the render is never called (nothing mounts the holder), but
// BlockNote requires one, and `content: "inline"` needs a `contentDOM`.
const alertBlockSpec = createBlockSpec(
    {
        type: "alert",
        propSchema: {
            textAlignment: defaultProps.textAlignment,
            textColor: defaultProps.textColor,
            type: { default: "warning", values: ["warning", "error", "info", "success"] },
        },
        content: "inline",
    },
    {
        render: () => {
            const dom = document.createElement("div");
            return { dom, contentDOM: dom };
        },
    }
);

// The math and diagram blocks and the inline math node of the editors
// (genos-frontend, `@blocknote/math-block` and `@blocknote/diagram-block`
// 0.57.0, both free / MPL): `mathBlock` and `diagram` are blocks whose content
// is PLAIN text (like a code block: text only, no marks), no props; inline
// `math` is the same, inline. The packages are React components this repo does
// not depend on, so only what conversion reads is mirrored: the type name, the
// props (none), the content kind and the node flags (`code`, `defining`,
// `isolating`), checked against the Yjs XML a real editor writes
// (`math_diagram_shapes.json`). Without them, an API body holding one
// throws in `blocksToYXmlFragment`, as an `alert` did before it was declared.
const plainBlockSpec = (type, meta) =>
    createBlockSpec(
        { type, propSchema: {}, content: "plain" },
        {
            meta,
            render: () => {
                const dom = document.createElement("div");
                return { dom, contentDOM: dom };
            },
        }
    );
const BLOCK_META = { code: true, defining: true, isolating: false };
// `createBlockSpec` returns a factory; called once in the schema below, like `alertBlockSpec`.
const mathBlockSpec = plainBlockSpec("mathBlock", BLOCK_META);
const diagramBlockSpec = plainBlockSpec("diagram", BLOCK_META);
const inlineMathSpec = () =>
    createInlineContentSpec(
        { type: "math", propSchema: {}, content: "plain" },
        {
            meta: { code: true },
            render: () => {
                const dom = document.createElement("span");
                return { dom, contentDOM: dom };
            },
        }
    );

// Schema holder only — never mounted. Mirrors the collaborative editors'
// schema (see the header); codeBlock gets the same spec so a fenced block's
// `language` prop round-trips. The editors build theirs from `codeBlockOptions`
// (`@blocknote/code-block`, default language "javascript"), which this repo
// does not depend on: here a code block written WITHOUT a language is "text",
// and one an editor saved always carries its own. Exported for the tests,
// which build and read documents with it.
let schemaHolder = null;

/** The collaborative editors' schema (see the header). Built fresh each call: a schema belongs to one editor. */
export const createEditorSchema = () => {
    // eslint-disable-next-line no-unused-vars
    const { audio, video, ...blockSpecs } = defaultBlockSpecs;
    return BlockNoteSchema.create({
        blockSpecs: {
            ...blockSpecs,
            codeBlock: createCodeBlockSpec({}),
            alert: alertBlockSpec(),
            mathBlock: mathBlockSpec(),
            diagram: diagramBlockSpec(),
        },
        inlineContentSpecs: { ...defaultInlineContentSpecs, ...inlineChipSpecs(), math: inlineMathSpec() },
    });
};

export const getSchemaHolder = () => {
    if (!schemaHolder) schemaHolder = BlockNoteEditor.create({ schema: createEditorSchema() });
    return schemaHolder;
};

/** Apply `blocks` to `doc`'s editor fragment as one diffed transaction. An
 * empty body becomes a single empty paragraph: the ProseMirror doc needs
 * at least one block (same rule as `applyNoteBodyToYjs`). A code block's
 * language is first set to an id the editors can render (MIP-1604): this
 * schema accepts any, but the editors throw on one they have no
 * highlighter for. */
export const applyBlocksToDoc = (doc, blocks) => {
    const replacement = Array.isArray(blocks) && blocks.length > 0 ? normalizeCodeBlockLanguages(blocks) : [{ type: "paragraph" }];
    doc.transact(() => {
        blocksToYXmlFragment(getSchemaHolder(), replacement, doc.getXmlFragment(FRAGMENT_NAME));
    }, TRANSACTION_ORIGIN);
};

export class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export const verifyInternalToken = (header, secret) => {
    const match = /^Bearer (.+)$/.exec(header || "");
    if (!match) throw new HttpError(401, "missing bearer token");
    try {
        jwt.verify(match[1], secret, { algorithms: ["HS256"], audience: INTERNAL_AUDIENCE });
    } catch {
        throw new HttpError(401, "invalid token");
    }
};

export const readJson = (request) =>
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
        if (!secret) throw new HttpError(503, "internal endpoint disabled");
        if (request.method !== "POST") throw new HttpError(405, "POST only");
        verifyInternalToken(request.headers.authorization, secret);
        const payload = await readJson(request);
        const { documentName, blocks } = payload || {};
        if (typeof documentName !== "string" || !ALLOWED_DOCUMENT.test(documentName)) {
            throw new HttpError(400, "documentName must be task-body:, my-note:, task-note: or chat-note:<id>");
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
