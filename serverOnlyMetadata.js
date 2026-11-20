// Comment metadata only the server may write (MIP-1752).
//
// genos-api's MCP tools stamp a comment they write with `metadata.via = {kind, app?}`
// (threadsWrite.js / threadsCreate.js check the shape), and the note editor shows it as
// "by Claude". That label is the product's "by the agent or by you" trust story, so it
// must not be forgeable. But browsers write the Yjs doc directly over Hocuspocus, and
// nothing looked at the metadata of a comment a browser wrote: anyone who could comment
// could put `via` on their own.
//
// Every update from a browser reaches the document with its Hocuspocus `Connection` as the
// Yjs transaction origin (editors, and viewers' comments applied by viewerComments.js alike).
// The server's own writes (API pushes through a direct connection) carry a string origin or
// none. So after a transaction with a Connection origin has touched `threads`, the comments
// IT touched are cleaned: `via` (the only server-only key) is removed, other metadata stays.
//
// Cleaned after the fact, not refused before it, on purpose. A refusal would have to close
// the connection (Hocuspocus has no way to drop one message), and a browser legitimately
// re-sends what it holds when the server missed it (a crash before the debounced store):
// that replay may include a real `via`, and the person would be locked out of the note on
// every reconnect. Stripping it fails safe (a missing label, never a false one).
// The cost is that other open tabs receive the forged update a moment before the correction,
// both in the same tick; the store is debounced, so the `via` is not persisted in practice, and the
// correction's own store overwrites it if it was.
//
// Only the comments a transaction changed are looked at, never all of them, so a person
// resolving a thread cannot strip the `via` of another, server-written one.

import { Connection } from "@hocuspocus/server";
import * as Y from "yjs";

export const THREADS_ROOT = "threads";
// Metadata keys a client may not write. Today only `via`: the server writes exactly
// `{via: {kind, app?}}` (threadsWrite.cleanMetadata).
export const SERVER_ONLY_METADATA_KEYS = ["via"];
// The origin of the correcting transaction: not a Connection, so it is not looked at again.
export const STRIP_ORIGIN = "strip-server-only-metadata";

const isClientOrigin = (origin) => origin instanceof Connection;

// `metadata` without the server-only keys, or the same object when it had none.
// Anything that is not a plain object (a nested Yjs type, a string) cannot be told from a
// smuggled value, and the editor never writes one, so it becomes `undefined`, as no metadata.
const cleaned = (metadata) => {
    if (metadata === undefined || metadata === null) return metadata;
    const plain = typeof metadata === "object" && !Array.isArray(metadata) && !(metadata instanceof Y.AbstractType);
    if (!plain) return undefined;
    if (!SERVER_ONLY_METADATA_KEYS.some((key) => Object.hasOwn(metadata, key))) return metadata;
    const rest = Object.fromEntries(Object.entries(metadata).filter(([key]) => !SERVER_ONLY_METADATA_KEYS.includes(key)));
    return Object.keys(rest).length > 0 ? rest : undefined;
};

// True when `yMap` (a comment or a thread) carried something to take out of its metadata.
const stripMap = (yMap) => {
    if (!(yMap instanceof Y.Map)) return false;
    const before = yMap.get("metadata");
    const after = cleaned(before);
    if (after === before) return false;
    yMap.set("metadata", after);
    return true;
};

const stripComments = (yThread) => {
    const comments = yThread.get("comments");
    let changed = false;
    if (comments instanceof Y.Array) for (const comment of comments) changed = stripMap(comment) || changed;
    return changed;
};

// Clean what `events` (a `threads` observeDeep batch) touched. Paths are relative to `threads`:
//   []                              a thread added or replaced: the thread and all its comments are new
//   [threadId]                      a thread's own fields: its metadata
//   [threadId, "comments"]          comments added
//   [threadId, "comments", index]   a comment's own fields: its metadata
export function stripServerOnlyMetadata(threads, events) {
    let changed = false;
    for (const event of events) {
        const [threadId, field] = event.path;
        if (event.path.length === 0) {
            for (const key of event.keysChanged ?? []) {
                const yThread = threads.get(key);
                if (!(yThread instanceof Y.Map)) continue;
                changed = stripMap(yThread) || changed;
                changed = stripComments(yThread) || changed;
            }
        } else if (event.path.length === 1) {
            if (event.keysChanged?.has("metadata")) changed = stripMap(threads.get(threadId)) || changed;
            // The thread's `comments` array itself replaced.
            if (event.keysChanged?.has("comments")) {
                const yThread = threads.get(threadId);
                if (yThread instanceof Y.Map) changed = stripComments(yThread) || changed;
            }
        } else if (event.path.length === 2 && field === "comments") {
            for (const item of event.changes.added) {
                for (const content of item.content.getContent()) changed = stripMap(content) || changed;
            }
        } else if (event.path.length === 3 && field === "comments") {
            if (event.keysChanged?.has("metadata")) changed = stripMap(event.target) || changed;
        }
    }
    return changed;
}

/** Watch `document`'s comment threads and take server-only metadata off whatever a client
 * wrote. `isClient` tells a browser's transaction from the server's own; `onStripped` hears
 * the connection (if any) the forged metadata came from. */
export function guardClientComments(document, { isClient = isClientOrigin, onStripped = () => {} } = {}) {
    const threads = document.getMap(THREADS_ROOT);
    threads.observeDeep((events, transaction) => {
        if (!isClient(transaction.origin)) return;
        // Corrections are made after this batch, as their own transaction.
        let changed = false;
        document.transact(() => {
            changed = stripServerOnlyMetadata(threads, events);
        }, STRIP_ORIGIN);
        if (changed) onStripped(transaction.origin);
    });
}
