// Django's verdict on one (token, document) pair, and the periodic re-check
// that keeps an open connection honest (MIP-714).
//
// Opening a document used to be the only check: once in, a connection kept
// whatever it had for as long as the socket lived, and it always had write.
// A viewer could edit by talking to this server directly, and somebody
// removed from a project or a note's share list kept reading and writing
// until they closed the tab.

import { Forbidden, Unauthorized } from "@hocuspocus/common";
import jwt from "jsonwebtoken";
import { applyViewerComment } from "./viewerComments.js";

// Owner and editor. Viewer (3), and anything Django may add later, reads only.
const WRITE_ROLES = new Set([1, 2]);

// What a 200 from `collab/access/check/` grants. Notes answer
// `{"role_id": 1|2|3}`; a surface with no note role (`task-body:`, whose
// audience is the project) answers `{"role_id": null}`, meaning its own ACL
// already granted write. Anything else — no body, no key, a role we don't
// know — opens read-only: the user may see the document, and Django didn't
// say they may change it.
export function readOnlyFor(body) {
    if (!body || typeof body !== "object" || !("role_id" in body)) return true;
    return !(body.role_id === null || WRITE_ROLES.has(body.role_id));
}

// One access check. Resolves to one of:
//   { allow: true, readOnly }        Django said 200
//   { allow: false, code, reason }   Django said no (400/401/403/404)
//   { allow: null }                  no answer: transport error, 5xx, other
// Never throws, so each caller picks its own failure mode: opening a
// document fails closed, the re-check keeps a connection Django already let
// in when it can't be asked.
export async function checkAccess({ baseUrl, documentName, token, fetchImpl = fetch, logger }) {
    let res;
    try {
        res = await fetchImpl(`${baseUrl}/collab/access/check/`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ document_name: documentName }),
        });
    } catch (err) {
        logger.error("access check fetch failed:", err);
        return { allow: null };
    }
    if (res.status === 200) {
        const body = await res.json().catch(() => undefined);
        return { allow: true, readOnly: readOnlyFor(body) };
    }
    if (res.status === 401) {
        // Expired or revoked token. 4401 also tells the provider not to retry
        // with it; the client reconnects once it holds a fresh one.
        return { allow: false, ...Unauthorized };
    }
    if (res.status === 400 || res.status === 403 || res.status === 404) {
        return { allow: false, ...Forbidden };
    }
    logger.error(`access check returned unexpected status=${res.status} for doc=${documentName}`);
    return { allow: null };
}

// At most this many checks in flight per sweep, so a sweep over every open
// connection doesn't arrive at Django as one burst.
const SWEEP_CONCURRENCY = 8;

// Re-ask Django about every open connection, every `intervalMs`:
//   - refused (left the project, unshared, token expired) → closed;
//   - role changed → `readOnly` follows it in place (Hocuspocus reads it on
//     every incoming update, so no reconnect is needed);
//   - no answer → left alone. The connection was let in by a real check, and
//     a Django blip must not drop every open editor at once.
// Direct connections (bodyReplace.js) aren't in `getConnections()`, so the
// server's own writes are never re-checked.
export function startAccessRecheck({ instance, check, intervalMs, logger }) {
    let running = false;

    async function sweep() {
        if (running) return; // the previous sweep is still waiting on Django
        running = true;
        try {
            const queue = [];
            for (const document of instance.documents.values()) {
                for (const connection of document.getConnections()) {
                    queue.push({ document, connection });
                }
            }
            // Two tabs of one user on one document share a token: ask once.
            const verdicts = new Map();
            const verdictFor = (documentName, token) => {
                const key = `${documentName}\n${token}`;
                if (!verdicts.has(key)) verdicts.set(key, check(documentName, token));
                return verdicts.get(key);
            };
            const worker = async () => {
                for (let item = queue.shift(); item; item = queue.shift()) {
                    const { document, connection } = item;
                    const token = connection.context && connection.context.token;
                    const verdict = token
                        ? await verdictFor(document.name, token)
                        : { allow: false, ...Unauthorized };
                    if (verdict.allow === null) continue;
                    if (verdict.allow === false) {
                        logger.warn(
                            `revoked user=${connection.context?.userId} doc=${document.name} code=${verdict.code}`,
                        );
                        connection.close({ code: verdict.code, reason: verdict.reason });
                    } else if (connection.readOnly !== verdict.readOnly) {
                        logger.info(
                            `role changed user=${connection.context?.userId} doc=${document.name} readOnly=${verdict.readOnly}`,
                        );
                        connection.readOnly = verdict.readOnly;
                    }
                }
            };
            await Promise.all(Array.from({ length: SWEEP_CONCURRENCY }, worker));
        } catch (err) {
            logger.error("access re-check sweep failed:", err);
        } finally {
            running = false;
        }
    }

    const timer = setInterval(sweep, intervalMs);
    // Never the reason the process stays up.
    timer.unref();
    return { sweep, stop: () => clearInterval(timer) };
}

// The Hocuspocus hooks that decide who may open a document and what they
// may do with it, for server.js to spread into its configuration. `sweep`
// runs the re-check now (tests; the timer runs it every `recheckMs`).
export function accessHooks({ secret, djangoBaseUrl, recheckMs, logger }) {
    // Django owns the document-name grammar (`views/note/collab_access_views.py`).
    // server.js used to parse the `my-note:` / `task-note:` / `chat-note:`
    // prefixes itself and map them to Django's numeric note-type constants by
    // hand — a duplicated grammar across two repos, whose default for an
    // unrecognised prefix was ALLOW. `task-body:` fell into that default, so
    // any valid token could read and write any task's body.
    const askDjango = (documentName, token) =>
        checkAccess({ baseUrl: djangoBaseUrl, documentName, token, logger });
    let recheck = null;

    const hooks = {
        // Runs PER DOCUMENT, not per socket: Hocuspocus keys its hook payloads
        // by `documentName` and re-runs this for each one a connection opens
        // (`ClientConnection.ts` — the Authentication message carries the
        // document name, and `setUpNewConnection` is deferred until this
        // resolves).
        //
        // That is exactly why the authorization check belongs HERE and not in
        // `onLoadDocument`. `onLoadDocument` only fires on a COLD load:
        // `Hocuspocus.createDocument` returns an already-cached document
        // before `loadDocument` — where the hook lives — is ever reached. So
        // the Django role check was skipped for any note somebody already had
        // open, which is precisely the interesting case for a shared note. A
        // second user could join a colleague's open document with no check at
        // all, read and write.
        async onAuthenticate({ token, documentName, connection }) {
            if (!token) {
                throw new Error("Authentication required");
            }

            let decoded;
            try {
                decoded = jwt.verify(token, secret, { algorithms: ["HS256"] });
            } catch {
                throw new Error("Invalid or expired token");
            }

            // A valid signature only says WHO you are. Django says what you
            // may open, and whether you may change it.
            const verdict = await askDjango(documentName, token);
            if (verdict.allow === null) {
                // Fail-closed: a Django outage must not become a free-for-all
                // read of every document.
                throw new Error("Permission check failed");
            }
            if (!verdict.allow) {
                logger.warn(`denied user=${decoded.user_id} doc=${documentName} code=${verdict.code}`);
                throw new Error("Access denied");
            }
            // `connection` is the configuration the Connection is built from,
            // and Hocuspocus refuses every document update from a read-only
            // one. Before this, a viewer was refused only by their own browser.
            connection.readOnly = verdict.readOnly;
            // The token is kept for the re-check.
            return { userId: decoded.user_id, token };
        },

        // A viewer may still comment (viewerComments.js). Their connection is
        // read-only, so Hocuspocus would refuse the comment; apply it here
        // instead when it is nothing but a comment, and let Hocuspocus refuse
        // the rest.
        async beforeHandleMessage({ connection, document, update }) {
            applyViewerComment({ connection, document, message: update, logger });
        },

        // Re-check open connections while the server is up.
        async onListen({ instance }) {
            recheck = startAccessRecheck({ instance, check: askDjango, intervalMs: recheckMs, logger });
        },

        async onDestroy() {
            recheck?.stop();
        },
    };
    return { hooks, sweep: () => recheck.sweep() };
}
