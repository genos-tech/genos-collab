// Which updates a viewer may still send (MIP-714).
//
// A viewer's connection is read-only, but viewers comment — on purpose: the
// note editors keep the comment button for them ("Comments stay enabled in
// both modes", genos-frontend 15564e6d). A BlockNote comment is two writes
// into the SAME Y.Doc as the body:
//   - its thread, in the `threads` Y.Map (YjsThreadStore), and
//   - its anchor, a `comment` mark on the commented text. y-prosemirror
//     stores a mark as a format attribute on the body's Y.XmlText, keyed
//     `comment--<hash>` because the mark may overlap itself (`excludes: ""`).
// So "read-only" can't mean "no updates at all" without breaking comments.
// It means: an update from a viewer is applied only if, once applied, the
// document reads exactly as before apart from those two things, and what
// changed in the threads is something the editor lets this person do: write,
// change and delete comments of their own, react, resolve.
//
// The test is on CONTENT, not on the update's encoding: apply the update to
// a throwaway copy and compare what the document says, before and after,
// with comment threads and comment marks taken out. That covers inserts,
// deletes, attribute and formatting changes, and new root types alike,
// without having to reason about which structs an update touches.

import * as Y from "yjs";
import * as decoding from "lib0/decoding";
import { MessageType, OutgoingMessage } from "@hocuspocus/server";
import { userKey } from "./commentAuthors.js";

// YjsThreadStore's map (genos-frontend `useCollaborativeBlockNote`).
export const THREADS_ROOT = "threads";

// `comment`, or the overlapping form y-prosemirror writes, `comment--` + an
// 8-character hash (its `hashedMarkNameRegex`).
const COMMENT_MARK = /^comment(--[a-zA-Z0-9+/=]{8})?$/;

// y-protocols' sync sub-messages that carry document changes.
const SYNC_STEP_2 = 1;
const SYNC_UPDATE = 2;

// Called before Hocuspocus handles each message from a connection. On a
// read-only connection, a document change that is only a comment is applied
// here, and the message is then answered as Hocuspocus answers a sync it has
// nothing new from: applied, acknowledged, no change refused. Anything else
// is left alone, for Hocuspocus to refuse.
export function applyViewerComment({ connection, document, message, logger }) {
    if (!connection.readOnly) return;
    let change;
    try {
        change = readDocumentChange(message);
    } catch {
        return;
    }
    if (change === null || !isCommentOnlyUpdate(document, change.update, connection.context?.userId)) {
        if (change !== null) {
            logger.warn(`refused a read-only edit user=${connection.context?.userId} doc=${document.name}`);
        }
        return;
    }
    // Same origin Hocuspocus passes for its own writes, so the update is
    // stored and broadcast like any other.
    Y.applyUpdate(document, change.update, connection);
    // Hocuspocus still handles the message after this. A sync step 2 it
    // acknowledges itself (its read-only branch acks an update the document
    // already holds), but a plain update it answers "not applied", which the
    // provider ignores — and then counts the comment as unsynced forever.
    // So acknowledge that one here; the provider counts the first answer.
    if (change.step === "update") {
        connection.send(new OutgoingMessage(document.name).writeSyncStatus(true).toUint8Array());
    }
}

// The document change a raw Hocuspocus message carries, or null if it
// carries none (awareness, sync step 1, stateless, ...). Throws on a
// malformed message; the caller treats that as "not a comment".
export function readDocumentChange(message) {
    const decoder = decoding.createDecoder(message);
    decoding.readVarString(decoder); // document name
    const type = decoding.readVarUint(decoder);
    if (type !== MessageType.Sync && type !== MessageType.SyncReply) return null;
    const step = decoding.readVarUint(decoder);
    if (step !== SYNC_STEP_2 && step !== SYNC_UPDATE) return null;
    return { step: step === SYNC_STEP_2 ? "step2" : "update", update: decoding.readVarUint8Array(decoder) };
}

// True when applying `update` to `doc` changes nothing but comment marks and
// what `userId` may change in the comment threads. `doc` itself is not touched.
export function isCommentOnlyUpdate(doc, update, userId) {
    const probe = new Y.Doc();
    try {
        Y.applyUpdate(probe, Y.encodeStateAsUpdate(doc));
        const before = readable(probe);
        const threads = threadEntries(probe);
        Y.applyUpdate(probe, update);
        // Structs whose dependencies are missing wait in `pending` and are
        // integrated later, when the rest arrives — unseen by this check.
        // So an update that can't be judged in full is not a comment.
        if (probe.store.pendingStructs !== null || probe.store.pendingDs !== null) return false;
        return readable(probe) === before && mayChangeThreads(threads, threadEntries(probe), userKey(userId));
    } catch {
        return false;
    } finally {
        probe.destroy();
    }
}

// What the threads hold, by entry: every thread and comment is an entry of the
// document with an id of its own, which a copy or a replacement never shares.
// "The same comment" below means the same entry, not the same text.
function threadEntries(doc) {
    const root = doc.getMap(THREADS_ROOT);
    // A map has keys only; a list in the same root is nothing the editor writes.
    const strays = [];
    for (let item = root._start; item !== null; item = item.right) {
        if (!item.deleted) strays.push(entryId(item));
    }
    const threads = new Map();
    for (const [key, item] of root._map) {
        if (!item.deleted) threads.set(entryId(item), snapshot(item.content.getContent()[item.length - 1], key));
    }
    return { strays: stable(strays), threads };
}

const entryId = (item, at = 0) => `${item.id.client}:${item.id.clock + at}`;

// A thread as plain data, or only `odd` when it has another shape than the editor's.
function snapshot(thread, key) {
    if (!(thread instanceof Y.Map) || !(thread.get("comments") instanceof Y.Array)) {
        return { odd: stable([key, tagged(thread)]) };
    }
    const comments = new Map();
    for (let item = thread.get("comments")._start; item !== null; item = item.right) {
        if (item.deleted) continue;
        item.content.getContent().forEach((comment, i) => comments.set(entryId(item, i), commentSnapshot(comment)));
    }
    return { fields: fieldsOf(thread, ["comments"]), comments };
}

function commentSnapshot(comment) {
    if (!(comment instanceof Y.Map)) return { odd: stable(tagged(comment)) };
    const byUser = comment.get("reactionsByUser");
    const reactions = new Map();
    if (byUser instanceof Y.Map) {
        for (const [key, reaction] of byUser) {
            const by = reaction instanceof Y.Map ? userKey(reaction.get("userId")) : "";
            reactions.set(key, { by, all: stable(tagged(reaction)) });
        }
    }
    const kept = byUser === undefined || byUser instanceof Y.Map ? ["reactionsByUser"] : [];
    return { by: userKey(comment.get("userId")), fields: fieldsOf(comment, kept), reactions };
}

const fieldsOf = (map, without) =>
    new Map([...map].filter(([key]) => !without.includes(key)).map(([key, v]) => [key, stable(tagged(v))]));

// A value with its kind, so that a shared map and a plain object with the same
// content (which the editor reads differently) are not taken for the same.
function tagged(v) {
    return v instanceof Y.AbstractType ? { type: v.constructor.name, is: typeValue(v) } : { is: v };
}

const changedKeys = (before, after) =>
    [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key));

// What `resolveThread`, `unresolveThread` and a new or deleted comment write.
const THREAD_STATE = ["resolved", "resolvedUpdatedAt", "resolvedBy", "updatedAt"];
// What changing one's own comment writes, besides its reactions.
const OWN_COMMENT = ["body", "metadata", "updatedAt", "deletedAt"];

// May `me` make this change? As the editor has it for a viewer: anybody may
// resolve and reopen; a comment, its words and the name on them are one's own,
// to delete too (Ken, 2026-12-25; genos-frontend `noteCommentAuth.ts`).
function mayChangeThreads(before, after, me) {
    if (before.strays !== after.strays) return false;
    for (const [id, was] of before.threads) {
        const now = after.threads.get(id);
        if (now?.odd !== undefined || (now && was.odd !== undefined)) continue; // compared below
        if (was.odd !== undefined) return false;
        for (const [commentId, comment] of was.comments) {
            if (!now?.comments.has(commentId) && !mayRemoveComment(comment, me)) return false;
        }
    }
    for (const [id, now] of after.threads) {
        const was = before.threads.get(id);
        if (now.odd !== undefined || was?.odd !== undefined) {
            if (now.odd !== was?.odd) return false;
            continue;
        }
        const changed = changedKeys(was?.fields ?? new Map(), now.fields);
        if (was && !changed.every((key) => THREAD_STATE.includes(key))) return false;
        if (changed.includes("resolvedBy") && !isMine(now.fields.get("resolvedBy"), me)) return false;
        for (const [commentId, comment] of now.comments) {
            if (!mayChangeComment(was?.comments.get(commentId), comment, me)) return false;
        }
    }
    return true;
}

// One's own, or one that was deleted before and only kept its place.
const mayRemoveComment = (was, me) =>
    was.odd === undefined && ((me !== "" && was.by === me) || was.fields.has("deletedAt"));

function mayChangeComment(was, now, me) {
    if (now.odd !== undefined || was?.odd !== undefined) return now.odd === was?.odd;
    const changed = changedKeys(was?.fields ?? new Map(), now.fields);
    const own = me !== "" && now.by === me && (!was || was.by === me);
    if (!own && (!was || changed.length > 0)) return false;
    if (was && !changed.every((key) => OWN_COMMENT.includes(key))) return false;
    for (const key of new Set([...(was?.reactions.keys() ?? []), ...now.reactions.keys()])) {
        const [old, current] = [was?.reactions.get(key), now.reactions.get(key)];
        if (old?.all === current?.all) continue;
        if (me === "" || (old && old.by !== me) || (current && current.by !== me)) return false;
    }
    return true;
}

// Is this field (as `fieldsOf` keeps it) nobody's name, or `me`?
function isMine(field, me) {
    const name = field === undefined ? undefined : JSON.parse(field).is;
    return name === undefined || name === null || (me !== "" && userKey(name) === me);
}

// Everything a reader of `doc` can see except comments, as one string.
function readable(doc) {
    const roots = [...doc.share.keys()].filter((name) => name !== THREADS_ROOT).sort();
    return stable(roots.map((name) => [name, typeValue(doc.share.get(name))]));
}

function typeValue(type) {
    if (type instanceof Y.Text) {
        // Effective content (the library's own reading of its format items),
        // so redundant formatting that Yjs cleans up on its own never counts
        // as a change.
        const runs = [];
        for (const op of type.toDelta()) {
            const attributes = withoutComments(op.attributes);
            const insert = typeof op.insert === "string" ? op.insert : value(op.insert);
            const last = runs[runs.length - 1];
            // A comment mark splits a run; with the mark taken out, the two
            // halves are one run again.
            if (typeof insert === "string" && last && typeof last.insert === "string" && stable(last.attributes) === stable(attributes)) {
                last.insert += insert;
            } else {
                runs.push({ insert, attributes });
            }
        }
        return { text: runs, attributes: type instanceof Y.XmlText ? type.getAttributes() : {} };
    }
    if (type instanceof Y.XmlElement) {
        return { element: type.nodeName, attributes: type.getAttributes(), children: type.toArray().map(value) };
    }
    // A root type nobody has asked for by kind yet (`doc.share` holds a bare
    // AbstractType until then), or a map/array: read its structs directly.
    const list = [];
    for (let item = type._start; item !== null; item = item.right) {
        if (item.deleted) continue;
        if (item.content instanceof Y.ContentFormat) {
            if (!COMMENT_MARK.test(item.content.key)) list.push({ format: item.content.key, value: item.content.value });
        } else {
            list.push(...item.content.getContent().map(value));
        }
    }
    const map = [];
    for (const [key, item] of [...type._map.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (!item.deleted) map.push([key, value(item.content.getContent()[item.length - 1])]);
    }
    return { list, map };
}

function value(v) {
    return v instanceof Y.AbstractType ? typeValue(v) : v;
}

function withoutComments(attributes) {
    const kept = {};
    for (const [key, v] of Object.entries(attributes || {})) {
        if (!COMMENT_MARK.test(key)) kept[key] = v;
    }
    return kept;
}

// JSON with sorted object keys, so equal content always compares equal.
function stable(v) {
    return JSON.stringify(v, (_, x) =>
        x && typeof x === "object" && !Array.isArray(x) && !(x instanceof Uint8Array)
            ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
            : x,
    );
}
