// Django's verdict on one (token, document) pair, and the periodic re-check
// that keeps an open connection honest (MIP-714).
//
// Opening a document used to be the only check: once in, a connection kept
// whatever it had for as long as the socket lived, and it always had write.
// A viewer could edit by talking to this server directly, and somebody
// removed from a project or a note's share list kept reading and writing
// until they closed the tab.

import { Forbidden, ResetConnection, Unauthorized } from "@hocuspocus/common";
import { makeTokenVerifier } from "./tokenVerify.js";
import { applyViewerComment } from "./viewerComments.js";
import { guardClientComments } from "./serverOnlyMetadata.js";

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

// Django marks the documents of an archived project or group chat `archived: true` next to the
// Viewer role (MIP-1938). An archived document is read-only for everyone, and the viewer exception
// for comments does not apply: nothing may be written to it until it is restored. Only an explicit
// `true` counts, so an older Django that never sends the key changes nothing.
export function archivedFor(body) {
    return !!body && typeof body === "object" && body.archived === true;
}

// What the client is told when a document was refused only because Django
// could not be asked (MIP-921). Every other refusal reaches it as
// Hocuspocus' own `permission-denied`. The client matches this literal
// (genos-frontend, useCollaborativeBlockNote) to reconnect instead of
// settling for its offline copy, so it never changes.
export const ACCESS_CHECK_UNAVAILABLE = "access-check-unavailable";

// Opening a document asks again when Django doesn't answer: a deploy of the
// api swaps its containers and the edge answers 502 for a few seconds, and a
// refused open leaves the person in a dead editor until they reopen it. Two
// retries, 1 s then 2 s after the failure, so about 3 s of waiting.
export const OPEN_RETRY_DELAYS_MS = [1000, 2000];
// Each try is abandoned after this long. `fetch` has no timeout of its own,
// and a Django that accepts the connection and never answers would otherwise
// run the whole open past Hocuspocus' `timeout` (30 s, not set in server.js):
// it then closes the socket with 4401, which stops the provider retrying for
// good. With these numbers the worst case is 3 tries x 4 s + 3 s = 15 s, half.
export const OPEN_ATTEMPT_TIMEOUT_MS = 4000;

// One access check. Resolves to one of:
//   { allow: true, readOnly, archived }  Django said 200
//   { allow: false, code, reason }   Django said no (400/401/403/404)
//   { allow: null, detail }          no answer: transport error, 5xx, other;
//                                    `detail` says which, for the caller's log
// Never throws and never logs, so each caller picks its own failure mode and
// its own volume: opening a document fails closed and says so once, the
// re-check keeps a connection Django already let in and summarizes a whole
// sweep in one line. `timeoutMs` abandons the try (as a no-answer) after
// that long; without it the try waits as long as Django does.
export async function checkAccess({ baseUrl, documentName, token, fetchImpl = fetch, timeoutMs }) {
    let res;
    try {
        res = await fetchImpl(`${baseUrl}/collab/access/check/`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ document_name: documentName }),
            signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
        });
    } catch (err) {
        return { allow: null, detail: noAnswerDetail(err, timeoutMs) };
    }
    const body = res.status === 200 ? await res.json().catch(() => undefined) : undefined;
    return verdictFrom(res.status, body);
}

// The api's cap on one batch (`MAX_BATCH_DOCUMENTS`, genos-api).
export const BATCH_SIZE = 100;
// A batch the api never answers must not hold the sweep forever.
export const BATCH_TIMEOUT_MS = 20_000;

// The re-check's question about many documents of ONE token, in one request
// (MIP-2735). Resolves to a Map of document name → the same verdict
// `checkAccess` gives, or to null when the batch route can't be used (an api
// without it, an answer this doesn't understand, or a 500): ask one by one
// then. A 500 is how one document the api fails on answers for the whole
// batch, and it must not stop the others being re-checked (MIP-2797). An
// api that is down or throttling (502/503/504, 429) is not asked again.
export async function checkAccessBatch({ baseUrl, documentNames, token, fetchImpl = fetch, timeoutMs = BATCH_TIMEOUT_MS }) {
    const all = (verdict) => new Map(documentNames.map((name) => [name, verdict]));
    let res;
    try {
        res = await fetchImpl(`${baseUrl}/collab/access/check/batch/`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ document_names: documentNames }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        return all({ allow: null, detail: noAnswerDetail(err, timeoutMs) });
    }
    if (res.status === 401) return all({ allow: false, ...Unauthorized });
    if (res.status === 429 || res.status > 500) return all(noAnswerFrom(res.status));
    if (res.status !== 200) return null;
    const results = (await res.json().catch(() => undefined))?.results;
    if (!results || typeof results !== "object") return null;
    return new Map(
        documentNames.map((name) => {
            const entry = Object.hasOwn(results, name) ? results[name] : undefined;
            return [name, verdictFrom(entry?.status, entry?.body)];
        }),
    );
}

function noAnswerDetail(err, timeoutMs) {
    return err?.name === "TimeoutError"
        ? `timed out after ${timeoutMs}ms`
        : `fetch failed: ${err?.cause?.code ?? err?.message}`;
}

// A status that says nothing about access. `throttled`: the person is over
// their own request limit, as opposed to an api that is down.
const noAnswerFrom = (status) => ({ allow: null, detail: `status=${status}`, ...(status === 429 && { throttled: true }) });

// Django's status (and, for a 200, its body) for one document, as a verdict.
function verdictFrom(status, body) {
    if (status === 200) {
        const archived = archivedFor(body);
        return { allow: true, readOnly: archived || readOnlyFor(body), archived };
    }
    // Expired or revoked token. 4401 also tells the provider not to retry
    // with it; the client reconnects once it holds a fresh one.
    if (status === 401) return { allow: false, ...Unauthorized };
    if (status === 400 || status === 403 || status === 404) return { allow: false, ...Forbidden };
    return noAnswerFrom(status);
}

// `checkAccess` for opening a document: a no-answer is asked again after each
// of `delaysMs`, and a real answer (yes or no) is final at once. Gives up with
// the last no-answer and `attempts`, how many tries it made.
export async function checkAccessForOpen({
    delaysMs = OPEN_RETRY_DELAYS_MS,
    attemptTimeoutMs = OPEN_ATTEMPT_TIMEOUT_MS,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    ...request
}) {
    for (let attempt = 0; ; attempt++) {
        const verdict = await checkAccess({ ...request, timeoutMs: attemptTimeoutMs });
        if (verdict.allow !== null) return verdict;
        if (attempt >= delaysMs.length) return { ...verdict, attempts: attempt + 1 };
        await sleep(delaysMs[attempt]);
    }
}

// At most this many checks in flight per sweep, so a sweep over every open
// connection doesn't arrive at Django as one burst.
const SWEEP_CONCURRENCY = 8;

// A 429 is no outage: the person's own requests used up their limit, so they
// decide how long it lasts. After this many re-checks in a row without a real
// answer for that reason the connection is closed, and opening again asks first.
export const MAX_THROTTLED_CHECKS = 3;

// Re-ask Django about every open connection, every `intervalMs`:
//   - refused (left the project, unshared, token expired) → closed;
//   - role changed → `readOnly` follows it in place (Hocuspocus reads it on
//     every incoming update, so no reconnect is needed);
//   - no answer, `MAX_THROTTLED_CHECKS` times in a row because the person is
//     over their request limit → closed;
//   - any other no answer → left alone. The connection was let in by a real check, and
//     a Django blip must not drop every open editor at once. A sweep that
//     got no answer says so in ONE warning (how many checks, and why), not
//     one error per document: a deploy used to print a line per open
//     document, every minute, for as long as Django took to come back.
// Direct connections (bodyReplace.js) aren't in `getConnections()`, so the
// server's own writes are never re-checked.
export function startAccessRecheck({ instance, check, checkMany, intervalMs, logger }) {
    let running = false;
    const throttled = new WeakMap(); // connection → 429s in a row

    // The verdicts by `documentName\ntoken`, for every pair a batch answered.
    async function askInBatches(queue) {
        const byToken = new Map(); // token → its document names
        for (const { document, connection } of queue) {
            const token = connection.context?.token;
            if (!token) continue;
            if (!byToken.has(token)) byToken.set(token, new Set());
            byToken.get(token).add(document.name);
        }
        const answered = new Map();
        // One batch at a time: the sweep is background work for the api.
        for (const [token, names] of byToken) {
            const all = [...names];
            for (let i = 0; i < all.length; i += BATCH_SIZE) {
                const verdicts = await checkMany(all.slice(i, i + BATCH_SIZE), token);
                for (const [name, verdict] of verdicts ?? []) answered.set(`${name}\n${token}`, verdict);
            }
        }
        return answered;
    }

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
            // One request per token for all of its documents (MIP-2735). A
            // token the batch route can't answer is asked one by one below.
            const batched = checkMany ? await askInBatches(queue) : new Map();
            // Two tabs of one user on one document share a token: ask once.
            const verdicts = new Map();
            const noAnswer = new Map(); // detail → checks that got no answer
            const verdictFor = (documentName, token) => {
                const key = `${documentName}\n${token}`;
                if (!verdicts.has(key)) {
                    verdicts.set(
                        key,
                        Promise.resolve(batched.get(key) ?? check(documentName, token)).then((verdict) => {
                            if (verdict.allow === null) {
                                const detail = verdict.detail ?? "unknown";
                                noAnswer.set(detail, (noAnswer.get(detail) ?? 0) + 1);
                            }
                            return verdict;
                        }),
                    );
                }
                return verdicts.get(key);
            };
            const worker = async () => {
                for (let item = queue.shift(); item; item = queue.shift()) {
                    const { document, connection } = item;
                    const token = connection.context && connection.context.token;
                    const verdict = token
                        ? await verdictFor(document.name, token)
                        : { allow: false, ...Unauthorized };
                    if (verdict.allow === null) {
                        if (!verdict.throttled) continue;
                        const times = (throttled.get(connection) ?? 0) + 1;
                        throttled.set(connection, times);
                        if (times < MAX_THROTTLED_CHECKS) continue;
                        logger.warn(
                            `closed after ${times} throttled access checks ` +
                                `user=${connection.context?.userId} doc=${document.name}`,
                        );
                        connection.close(ResetConnection);
                        continue;
                    }
                    throttled.delete(connection);
                    if (verdict.allow === false) {
                        logger.warn(
                            `revoked user=${connection.context?.userId} doc=${document.name} code=${verdict.code}`,
                        );
                        connection.close({ code: verdict.code, reason: verdict.reason });
                    } else {
                        if (connection.readOnly !== verdict.readOnly) {
                            logger.info(
                                `role changed user=${connection.context?.userId} doc=${document.name} readOnly=${verdict.readOnly}`,
                            );
                            connection.readOnly = verdict.readOnly;
                        }
                        // Archived or restored while the document is open (MIP-1938).
                        const archived = verdict.archived === true;
                        if (connection.context && !!connection.context.archived !== archived) {
                            logger.info(
                                `archive changed user=${connection.context.userId} doc=${document.name} archived=${archived}`,
                            );
                            connection.context.archived = archived;
                        }
                    }
                }
            };
            await Promise.all(Array.from({ length: SWEEP_CONCURRENCY }, worker));
            if (noAnswer.size > 0) {
                const unanswered = [...noAnswer.values()].reduce((sum, n) => sum + n, 0);
                const why = [...noAnswer].map(([detail, n]) => `${detail} x${n}`).join(", ");
                logger.warn(
                    `access re-check: ${unanswered} of ${verdicts.size} access checks got no answer ` +
                        `(${why}); the connections they cover were left open`,
                );
            }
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

// A browser's access token now lives 30 minutes (MIP-2242). The token a connection opened with is
// the one the re-check sends to Django, so without a way to renew it every open editor would be
// cut off at the first re-check after it expired. The client sends a fresh token as a stateless
// message `{"type":"token","token":"<jwt>"}`; it replaces the stored one only if it is validly
// signed, unexpired and belongs to the SAME user. Django still decides access on the next re-check.
// `verifyToken` is the same HS256/RS256 verifier the connection opened with (tokenVerify.js,
// MIP-2243); without one, `secret` verifies HS256 only.
export function renewConnectionToken({ connection, payload, secret, verifyToken, logger }) {
    let message;
    try {
        message = JSON.parse(payload);
    } catch {
        return false;
    }
    if (!message || message.type !== "token" || typeof message.token !== "string") return false;
    const context = connection && connection.context;
    if (!context || !context.userId) return false;
    try {
        const verify = verifyToken || makeTokenVerifier({ secret });
        const decoded = verify(message.token);
        if (decoded.user_id !== context.userId) {
            logger.warn(`token renewal for another user refused user=${context.userId}`);
            return false;
        }
    } catch {
        return false;
    }
    context.token = message.token;
    return true;
}

// The Hocuspocus hooks that decide who may open a document and what they
// may do with it, for server.js to spread into its configuration. `sweep`
// runs the re-check now (tests; the timer runs it every `recheckMs`).
export function accessHooks({
    secret,
    publicKey = "",
    extraPublicKeys = "",
    acceptHs256 = true,
    djangoBaseUrl,
    recheckMs,
    logger,
    openRetryDelaysMs = OPEN_RETRY_DELAYS_MS,
    authors,
}) {
    // Django owns the document-name grammar (`views/note/collab_access_views.py`).
    // server.js used to parse the `my-note:` / `task-note:` / `chat-note:`
    // prefixes itself and map them to Django's numeric note-type constants by
    // hand — a duplicated grammar across two repos, whose default for an
    // unrecognised prefix was ALLOW. `task-body:` fell into that default, so
    // any valid token could read and write any task's body.
    const askDjango = (documentName, token) =>
        checkAccess({ baseUrl: djangoBaseUrl, documentName, token });
    // Opening is where a person is waiting, so it asks again (MIP-921).
    const askDjangoToOpen = (documentName, token) =>
        checkAccessForOpen({ baseUrl: djangoBaseUrl, documentName, token, delaysMs: openRetryDelaysMs });
    const askDjangoMany = (documentNames, token) =>
        checkAccessBatch({ baseUrl: djangoBaseUrl, documentNames, token });
    let recheck = null;
    // HS256 (`secret`) and RS256 (`publicKey`) both verify during the MIP-2243 transition.
    const verifyToken = makeTokenVerifier({ secret, publicKey, acceptHs256, extraPublicKeys });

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
                decoded = verifyToken(token);
            } catch {
                throw new Error("Invalid or expired token");
            }

            // A valid signature only says WHO you are. Django says what you
            // may open, and whether you may change it.
            const verdict = await askDjangoToOpen(documentName, token);
            if (verdict.allow === null) {
                // Fail-closed: a Django outage must not become a free-for-all
                // read of every document. Still refused after the retries,
                // but the client is told it was because Django couldn't be
                // asked: Hocuspocus sends an error's `reason` (and
                // otherwise `permission-denied`) in the PermissionDenied
                // message, which the provider hands to onAuthenticationFailed.
                // The message stays fixed: Hocuspocus prints it to the log
                // outside logRedaction.
                logger.warn(
                    `access check unavailable user=${decoded.user_id} doc=${documentName} ` +
                        `attempts=${verdict.attempts} last=${verdict.detail}`,
                );
                throw Object.assign(new Error("Permission check failed"), {
                    reason: ACCESS_CHECK_UNAVAILABLE,
                });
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
            return { userId: decoded.user_id, token, archived: verdict.archived };
        },

        async onStateless({ connection, payload }) {
            renewConnectionToken({ connection, payload, verifyToken, logger });
        },

        // A viewer may still comment (viewerComments.js). Their connection is
        // read-only, so Hocuspocus would refuse the comment; apply it here
        // instead when it is nothing but a comment, and let Hocuspocus refuse
        // the rest.
        async beforeHandleMessage({ connection, document, update }) {
            // Before a viewer's comment is applied below, and Hocuspocus applies the rest.
            authors?.received(connection, update);
            // An archived document takes no comment either (MIP-1938).
            if (connection.context?.archived) return;
            applyViewerComment({ connection, document, message: update, logger });
        },

        // A browser may not write server-only comment metadata (`via`, the "by Claude"
        // label): it is taken back off whatever a connection wrote (serverOnlyMetadata.js).
        async afterLoadDocument({ document }) {
            try {
                guardClientComments(document, {
                    onStripped: (connection) =>
                        logger.warn(
                            `stripped server-only comment metadata user=${connection?.context?.userId} doc=${document.name}`,
                        ),
                });
            } catch (err) {
                // A document that cannot be watched is still served: this guard is not the access check.
                logger.error(`could not watch comments doc=${document.name}: ${err.message}`);
            }
            // Who sends each comment, kept outside the document (commentAuthors.js).
            try {
                authors?.watch(document);
            } catch (err) {
                logger.error(`could not record comment authors doc=${document.name}: ${err.message}`);
            }
        },

        // Re-check open connections while the server is up.
        async onListen({ instance }) {
            recheck = startAccessRecheck({
                instance,
                check: askDjango,
                checkMany: askDjangoMany,
                intervalMs: recheckMs,
                logger,
            });
        },

        async onDestroy() {
            recheck?.stop();
            // A deploy stops the server: what waits to be recorded is written first.
            await authors?.stop();
        },
    };
    return { hooks, sweep: () => recheck.sweep() };
}
