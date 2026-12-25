// Server-side flood limits for the editor socket (MIP-2233).
//
// Three limits, each tunable by environment variable, each refused with a
// logged reason:
//   - connection attempts per client address per minute, with a short ban;
//   - the size of one message a client sends;
//   - the stored size of one document: once a document is at the cap, a
//     message that WRITES to it is refused (a viewer's read of it still works),
//     so a single note cannot grow until the Postgres volume fills.
//
// This is `@hocuspocus/extension-throttle`'s logic, written here because the
// extension keys on `x-real-ip` / the WHOLE `x-forwarded-for` string. A client
// writes the front of that header, so it could dodge the limit by changing it
// on every connect, or get a neighbour banned by sending theirs. Here the
// address is the entry our own proxy appended (COLLAB_TRUSTED_PROXY_HOPS from
// the right; Railway's edge is one hop). With TRUST_CLOUDFLARE_IP=1 and that
// entry inside Cloudflare's ranges, it is the visitor's address Cloudflare
// reports (cloudflare.js). Addresses are held in memory for the window only and
// never logged.

import * as Y from "yjs";
import * as decoding from "lib0/decoding";
import { MessageTooBig, Forbidden } from "@hocuspocus/common";
import { visitorAddress } from "./cloudflare.js";

// Hocuspocus MessageType: Sync = 0. y-protocols sync: step1 = 0, step2 = 1, update = 2.
const MESSAGE_SYNC = 0;
const SYNC_STEP_1 = 0;
const EMPTY_UPDATE_BYTES = 2;

export const DEFAULTS = {
    maxUpdateBytes: 5 * 1024 * 1024,
    maxDocumentBytes: 5 * 1024 * 1024,
    connectsPerMinute: 120,
    banSeconds: 120,
    trustedProxyHops: 1,
    trustCloudflare: false,
};

// Number from the environment; unset or blank is the default, 0 is "off" where
// that makes sense, anything else that is not a non-negative integer is the default.
function envInt(env, name, fallback, logger) {
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) {
        logger?.warn(`${name} is not a non-negative integer, using ${fallback}`);
        return fallback;
    }
    return value;
}

export function limitsFromEnv(env = process.env, logger) {
    return {
        maxUpdateBytes: envInt(env, "COLLAB_MAX_UPDATE_BYTES", DEFAULTS.maxUpdateBytes, logger),
        maxDocumentBytes: envInt(env, "COLLAB_MAX_DOCUMENT_BYTES", DEFAULTS.maxDocumentBytes, logger),
        connectsPerMinute: envInt(env, "COLLAB_CONNECTS_PER_MINUTE", DEFAULTS.connectsPerMinute, logger),
        banSeconds: envInt(env, "COLLAB_CONNECT_BAN_SECONDS", DEFAULTS.banSeconds, logger),
        trustedProxyHops: envInt(env, "COLLAB_TRUSTED_PROXY_HOPS", DEFAULTS.trustedProxyHops, logger),
        // The name and the accepted values are genos-sockets' and genos-api's.
        trustCloudflare: ["1", "true", "yes", "on"].includes(
            String(env.TRUST_CLOUDFLARE_IP ?? "")
                .trim()
                .toLowerCase(),
        ),
    };
}

/**
 * The client address as the trusted proxy saw it. With `trustCloudflare`, and
 * Cloudflare in front, the last entry is an edge shared by many visitors, so the
 * address Cloudflare reports is used instead.
 */
export function clientIp(request, trustedProxyHops, trustCloudflare = false) {
    const forwarded = String(request?.headers?.["x-forwarded-for"] ?? "");
    const parts = forwarded
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
    if (trustedProxyHops > 0 && parts.length >= trustedProxyHops) {
        const visitor = trustCloudflare
            ? visitorAddress(parts.at(-1), request.headers["cf-connecting-ip"])
            : null;
        return visitor ?? parts[parts.length - trustedProxyHops].slice(0, 64);
    }
    return String(request?.socket?.remoteAddress ?? "unknown").slice(0, 64);
}

const MAX_TRACKED_ADDRESSES = 10_000;

/** A sliding-window attempt counter per address. `refuse(ip)` is true when it is over the limit. */
export function createConnectThrottle({ perMinute, banSeconds, now = Date.now }) {
    const attempts = new Map(); // ip -> timestamps in the last minute
    const bannedUntil = new Map(); // ip -> ms
    const WINDOW_MS = 60_000;

    function sweep(t) {
        for (const [ip, until] of bannedUntil) if (until <= t) bannedUntil.delete(ip);
        for (const [ip, stamps] of attempts) {
            const fresh = stamps.filter((s) => s > t - WINDOW_MS);
            if (fresh.length) attempts.set(ip, fresh);
            else attempts.delete(ip);
        }
    }

    return function refuse(ip) {
        if (!perMinute) return false;
        const t = now();
        if ((bannedUntil.get(ip) ?? 0) > t) return true;
        bannedUntil.delete(ip);
        if (attempts.size >= MAX_TRACKED_ADDRESSES && !attempts.has(ip)) {
            sweep(t);
            // Still full of distinct live addresses: stop tracking new ones instead of growing.
            if (attempts.size >= MAX_TRACKED_ADDRESSES) return false;
        }
        const stamps = (attempts.get(ip) ?? []).filter((s) => s > t - WINDOW_MS);
        stamps.push(t);
        attempts.set(ip, stamps);
        if (stamps.length > perMinute) {
            bannedUntil.set(ip, t + banSeconds * 1000);
            attempts.delete(ip);
            return true;
        }
        return false;
    };
}

/** What a raw client message is: its type and, for a sync message, its step. */
export function describeMessage(message) {
    try {
        const decoder = decoding.createDecoder(message);
        decoding.readVarString(decoder); // document name
        const type = decoding.readVarUint(decoder);
        if (type !== MESSAGE_SYNC) return { type, writes: false };
        const step = decoding.readVarUint(decoder);
        if (step === SYNC_STEP_1) return { type, writes: false };
        // A client answers every sync with a step 2 that is often empty (an empty Yjs update is
        // two bytes); that is a read, and refusing it would stop anyone opening a full document.
        const payload = decoding.readVarUint8Array(decoder);
        return { type, writes: payload.length > EMPTY_UPDATE_BYTES };
    } catch {
        return { type: null, writes: false };
    }
}

class Refusal extends Error {
    constructor(close, message) {
        super(message);
        this.code = close.code;
        this.reason = close.reason;
    }
}

/**
 * Wrap a hooks object so that connecting and every message pass the limits
 * first. `hooks.beforeHandleMessage` (the access hooks' viewer-comment handler)
 * still runs afterwards.
 */
export function withFloodLimits(hooks, { limits = limitsFromEnv(), logger, now = Date.now } = {}) {
    const refuseConnect = createConnectThrottle({
        perMinute: limits.connectsPerMinute,
        banSeconds: limits.banSeconds,
        now,
    });
    // Exact encoded size per open document, refreshed only when the running
    // estimate says the cap may have been crossed (encoding a large document
    // on every keystroke would be its own load).
    const sizes = new WeakMap();

    function documentBytes(document, incoming) {
        let entry = sizes.get(document);
        if (!entry) {
            entry = { bytes: Y.encodeStateAsUpdate(document).length + incoming };
            sizes.set(document, entry);
        } else {
            entry.bytes += incoming; // an over-estimate: deletions and merges shrink it
        }
        return entry;
    }

    const previousOnConnect = hooks.onConnect;
    const previousBefore = hooks.beforeHandleMessage;

    return {
        ...hooks,

        async onConnect(payload) {
            const ip = clientIp(payload.request, limits.trustedProxyHops, limits.trustCloudflare);
            if (refuseConnect(ip)) {
                logger?.warn(
                    `connection refused: too many attempts from one address (limit ${limits.connectsPerMinute}/min, ban ${limits.banSeconds}s)`,
                );
                throw new Refusal(Forbidden, "too many connection attempts");
            }
            return previousOnConnect?.(payload);
        },

        async beforeHandleMessage(payload) {
            const { update: message, document, documentName } = payload;
            const size = message?.length ?? message?.byteLength ?? 0;
            if (limits.maxUpdateBytes && size > limits.maxUpdateBytes) {
                logger?.warn(
                    `message refused: ${size} bytes is over the ${limits.maxUpdateBytes}-byte limit doc=${documentName}`,
                );
                throw new Refusal(MessageTooBig, "message too big");
            }
            if (limits.maxDocumentBytes && document && describeMessage(message).writes) {
                let entry = documentBytes(document, size);
                if (entry.bytes > limits.maxDocumentBytes) {
                    entry.bytes = Y.encodeStateAsUpdate(document).length + size; // exact (plus this message) before refusing
                    if (entry.bytes > limits.maxDocumentBytes) {
                        logger?.warn(
                            `write refused: document is ${entry.bytes} bytes, over the ${limits.maxDocumentBytes}-byte limit doc=${documentName}`,
                        );
                        throw new Refusal(MessageTooBig, "document too big");
                    }
                }
            }
            return previousBefore?.(payload);
        },
    };
}
