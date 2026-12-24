// Orphan sweep for `yjs_documents` (MIP-812).
//
// A collaborative note or task body is a Yjs document that THIS service
// persists, keyed by name (`my-note:12`, `task-body:7`, ...). genos-api owns
// the notes and tasks themselves. Deleting one there never reaches this
// table, so the deleted content stays here indefinitely. genos-api cannot
// remove the row (collab writes it), and nothing signals collab on a delete,
// so this is a sweep: find the rows whose parent is gone, and, only when
// asked, delete them.
//
// A wrong delete is permanent loss of somebody's note (the Yjs doc also
// holds the comment threads, which exist nowhere else), so every choice here
// leans to "keep":
//
// - DRY-RUN BY DEFAULT. Deleting takes the explicit `apply` option, and a
//   dry run's connections are read-only at the Postgres level.
// - It reads NAMES and timestamps only. `data` is never selected, and the
//   report prints counts and id ranges only: never a name, not even a masked
//   shape of an unparseable one (MIP-1859: its letters can be content too).
// - A name that is not exactly `<known prefix>:<canonical positive integer>`
//   is reported and never deleted. The grammar is stricter than genos-api's
//   `parse_document_name` (whose `int()` accepts " 12", "+12", "1_2").
// - A live parent keeps its document. Only two kinds of document are ever
//   deleted: parent row GONE, or (opt-in) parent soft-deleted long enough
//   ago. A document whose parent was soft-deleted is report-only by default,
//   because a soft-deleted task can be restored and its comment threads live
//   only in the document.
// - Grace period: the document itself must have been idle for `graceDays`.
//   Notes are hard-deleted with no deletion time, so a note's document going
//   quiet is the only clock there is; for a soft-deleted task the latest
//   DELETED TaskActivity must also be older than the grace.
// - Misconfiguration is the real danger: pointed at the wrong database (or
//   an empty one) every parent would look missing. So a parent table that
//   does not exist, or is empty, aborts the run; an id above the highest id
//   the parent table has ever shown is "unexplained" and kept; and a delete
//   run aborts whole if it would remove more than `maxDelete` documents.
// - The candidates are computed twice and only the intersection is deleted,
//   with `updated_at < cutoff` in the DELETE itself, so a document written
//   (or a parent restored) while the run was working survives.

import { readFileSync } from "node:fs";
import pg from "pg";
import { pgSslConfig } from "./transport.js";

const { Pool } = pg;

// The document-name grammar, and where each family's parent lives. Table
// names are genos-api's Django defaults (`origin` app label, no `db_table`
// overrides): PersonalNoteMaster, TaskNoteMaster, ChatNoteMaster, TaskMaster.
export const FAMILIES = {
    "my-note": { kind: "note", table: "origin_personalnotemaster", idColumn: "note_id" },
    "task-note": { kind: "note", table: "origin_tasknotemaster", idColumn: "note_id" },
    "chat-note": { kind: "note", table: "origin_chatnotemaster", idColumn: "note_id" },
    "task-body": { kind: "task", table: "origin_taskmaster", idColumn: "task_id" },
};
export const ACTIVITY_TABLE = "origin_taskactivity";

// Canonical form only: no sign, no leading zero, no whitespace, at most 18
// digits (fits a bigint). `$` without the `m` flag anchors the true end.
const NAME_RE = new RegExp(`^(${Object.keys(FAMILIES).join("|")}):([1-9][0-9]{0,17})$`);

export function parseDocumentName(name) {
    if (typeof name !== "string") return null;
    const m = NAME_RE.exec(name);
    return m ? { family: m[1], id: m[2] } : null;
}

export const V = Object.freeze({
    LIVE: "live",
    UNPARSEABLE: "unparseable",
    UNEXPLAINED_ID: "id_beyond_parent_table",
    RECENT: "recently_written",
    SOFT_REPORT_ONLY: "task_soft_deleted_report_only",
    SOFT_NO_TIMESTAMP: "task_soft_deleted_no_delete_time",
    SOFT_IN_GRACE: "task_soft_deleted_within_grace",
    ORPHAN_MISSING: "orphan_parent_missing",
    ORPHAN_SOFT_DELETED: "orphan_task_soft_deleted_past_grace",
});
export const DELETABLE = new Set([V.ORPHAN_MISSING, V.ORPHAN_SOFT_DELETED]);

const DAY_MS = 24 * 60 * 60 * 1000;

export class SweepAbort extends Error {}

// ---- classification (pure) ------------------------------------------------

// `state[family]` = { present: Map<id, {isDeleted}>, maxId: bigint,
// deletedAt: Map<id, Date> }, built by `fetchParentState`.
export function classifyDocument({ name, updatedAt }, state, { now, graceDays, includeSoftDeletedTasks }) {
    const parsed = parseDocumentName(name);
    if (!parsed) return V.UNPARSEABLE;
    const { family, id } = parsed;
    const parent = state[family];
    // No parent state for a family that has documents is a bug in the
    // caller, never "no parent": refuse rather than call it an orphan.
    if (!parent) throw new SweepAbort(`no parent state loaded for ${family}`);

    const cutoff = now.getTime() - graceDays * DAY_MS;
    const idle =
        updatedAt instanceof Date && !Number.isNaN(updatedAt.getTime()) && updatedAt.getTime() < cutoff;

    const row = parent.present.get(id);
    if (row && !row.isDeleted) return V.LIVE;

    if (!row) {
        if (BigInt(id) > parent.maxId) return V.UNEXPLAINED_ID;
        return idle ? V.ORPHAN_MISSING : V.RECENT;
    }

    // Soft-deleted task (only TaskMaster carries the flag).
    if (!includeSoftDeletedTasks) return V.SOFT_REPORT_ONLY;
    const deletedAt = parent.deletedAt.get(id);
    if (!(deletedAt instanceof Date) || Number.isNaN(deletedAt.getTime())) return V.SOFT_NO_TIMESTAMP;
    if (deletedAt.getTime() >= cutoff) return V.SOFT_IN_GRACE;
    return idle ? V.ORPHAN_SOFT_DELETED : V.RECENT;
}

// ---- reporting (pure) -----------------------------------------------------

export function summarize(rows) {
    const byFamily = {};
    let unparseable = 0;
    for (const r of rows) {
        if (r.verdict === V.UNPARSEABLE) {
            // A count only: an unparseable name is never shown, masked or not (MIP-1859).
            unparseable += 1;
            continue;
        }
        const f = (byFamily[r.family] ||= { total: 0, verdicts: {}, deletable: null });
        f.total += 1;
        f.verdicts[r.verdict] = (f.verdicts[r.verdict] || 0) + 1;
        if (DELETABLE.has(r.verdict)) {
            const id = BigInt(r.id);
            f.deletable = f.deletable
                ? { count: f.deletable.count + 1, minId: id < f.deletable.minId ? id : f.deletable.minId, maxId: id > f.deletable.maxId ? id : f.deletable.maxId }
                : { count: 1, minId: id, maxId: id };
        }
    }
    const wouldDelete = rows.filter((r) => DELETABLE.has(r.verdict)).length;
    return { total: rows.length, byFamily, unparseable, wouldDelete };
}

export function formatReport(summary, { apply, graceDays, includeSoftDeletedTasks, maxDelete }) {
    const lines = [];
    lines.push(`mode: ${apply ? "DELETE" : "dry-run (nothing is deleted)"}`);
    lines.push(
        `grace: ${graceDays} days, soft-deleted tasks: ${includeSoftDeletedTasks ? "eligible" : "report-only"}, max delete: ${maxDelete}`,
    );
    lines.push(`yjs_documents rows examined: ${summary.total}`);
    for (const family of Object.keys(FAMILIES)) {
        const f = summary.byFamily[family];
        if (!f) continue;
        lines.push(`${family}:<id>  total=${f.total}`);
        for (const [verdict, n] of Object.entries(f.verdicts).sort()) {
            const del = DELETABLE.has(verdict) ? "  <- deletable" : "";
            lines.push(`    ${verdict}: ${n}${del}`);
        }
        if (f.deletable) {
            lines.push(`    deletable ids: ${f.deletable.minId}..${f.deletable.maxId}`);
        }
    }
    lines.push(`unparseable names (kept, never deleted): ${summary.unparseable}`);
    lines.push(`would delete: ${summary.wouldDelete}`);
    return lines.join("\n");
}

// ---- database reads -------------------------------------------------------

const CHUNK = 5000;
const chunks = (arr) => {
    const out = [];
    for (let i = 0; i < arr.length; i += CHUNK) out.push(arr.slice(i, i + CHUNK));
    return out;
};

async function requireTable(pool, table, what) {
    const { rows } = await pool.query("SELECT to_regclass($1) AS t", [table]);
    if (!rows[0] || rows[0].t === null) {
        throw new SweepAbort(
            `${what} table "${table}" does not exist on the connection used for ` +
                `${table === "yjs_documents" ? "the document store" : "parent lookups"}. ` +
                "Wrong database? Refusing to treat every document as an orphan.",
        );
    }
}

// Names and timestamps only. `data` is deliberately not in this query.
export async function listDocuments(yjsPool) {
    await requireTable(yjsPool, "yjs_documents", "yjs_documents");
    const { rows } = await yjsPool.query("SELECT document_name, updated_at FROM yjs_documents ORDER BY document_name");
    return rows.map((r) => ({ name: r.document_name, updatedAt: r.updated_at }));
}

// Parent state for the ids the documents name. Any error propagates: a failed
// lookup must never read as "parent missing".
export async function fetchParentState(apiPool, idsByFamily, { includeSoftDeletedTasks }) {
    const state = {};
    for (const [family, ids] of Object.entries(idsByFamily)) {
        if (ids.length === 0) continue;
        const { table, idColumn, kind } = FAMILIES[family];
        await requireTable(apiPool, table, family);
        const top = await apiPool.query(`SELECT ${idColumn}::text AS id FROM ${table} ORDER BY ${idColumn} DESC LIMIT 1`);
        if (top.rows.length === 0) {
            throw new SweepAbort(
                `"${table}" is empty but ${ids.length} ${family} documents exist. ` +
                    "Wrong database? Refusing to treat every document as an orphan.",
            );
        }
        const present = new Map();
        for (const part of chunks(ids)) {
            const sql =
                kind === "task"
                    ? `SELECT ${idColumn}::text AS id, is_deleted FROM ${table} WHERE ${idColumn} = ANY($1::bigint[])`
                    : `SELECT ${idColumn}::text AS id, FALSE AS is_deleted FROM ${table} WHERE ${idColumn} = ANY($1::bigint[])`;
            const { rows } = await apiPool.query(sql, [part]);
            for (const r of rows) present.set(r.id, { isDeleted: r.is_deleted === true });
        }
        const deletedAt = new Map();
        if (kind === "task" && includeSoftDeletedTasks) {
            const softIds = [...present].filter(([, v]) => v.isDeleted).map(([id]) => id);
            if (softIds.length > 0) {
                await requireTable(apiPool, ACTIVITY_TABLE, "task activity");
                for (const part of chunks(softIds)) {
                    const { rows } = await apiPool.query(
                        `SELECT task_id::text AS id, MAX(ts_created_at) AS deleted_at FROM ${ACTIVITY_TABLE}
                         WHERE action_type = 'deleted' AND task_id = ANY($1::bigint[]) GROUP BY task_id`,
                        [part],
                    );
                    for (const r of rows) deletedAt.set(r.id, r.deleted_at);
                }
            }
        }
        state[family] = { present, maxId: BigInt(top.rows[0].id), deletedAt };
    }
    return state;
}

// ---- the sweep ------------------------------------------------------------

export async function plan({ yjsPool, apiPool, now, graceDays, includeSoftDeletedTasks }) {
    const docs = await listDocuments(yjsPool);
    const idsByFamily = {};
    for (const d of docs) {
        const p = parseDocumentName(d.name);
        if (p) (idsByFamily[p.family] ||= []).push(p.id);
    }
    const state = await fetchParentState(apiPool, idsByFamily, { includeSoftDeletedTasks });
    return docs.map((d) => {
        const parsed = parseDocumentName(d.name);
        return {
            name: d.name,
            family: parsed?.family ?? null,
            id: parsed?.id ?? null,
            verdict: classifyDocument(d, state, { now, graceDays, includeSoftDeletedTasks }),
        };
    });
}

/** The sweep of the documents, then of the records of who sent their comments (commentAuthors.js): those
 * whose document is gone and that are older than the grace period, whoever removed it. Records of more
 * than `maxDelete` documents, or no document at all, means that the documents are what is missing: then
 * every record stays. */
export async function sweep(options) {
    const result = await sweepDocuments(options);
    if (!options.apply) return result;
    const { yjsPool, graceDays = 30, maxDelete = 100, now = () => new Date() } = options;
    try {
        const { rows } = await yjsPool.query("SELECT to_regclass('yjs_comment_authors') AS t");
        if (!rows[0]?.t) return result;
        const gone = `a.first_seen < $1
            AND NOT EXISTS (SELECT 1 FROM yjs_documents d WHERE d.document_name = a.document_name)`;
        const cutoff = new Date(now().getTime() - graceDays * DAY_MS);
        const found = await yjsPool.query(
            `SELECT DISTINCT a.document_name AS name, EXISTS (SELECT 1 FROM yjs_documents) AS "anyLeft"
             FROM yjs_comment_authors a WHERE ${gone} LIMIT $2`,
            [cutoff, maxDelete + 1],
        );
        if (found.rows.length === 0) return result;
        if (!found.rows[0].anyLeft) throw new SweepAbort("no document is stored at all");
        if (found.rows.length > maxDelete) throw new SweepAbort(`they belong to more than ${maxDelete} documents`);
        const deleted = await yjsPool.query(
            `DELETE FROM yjs_comment_authors a WHERE ${gone} AND a.document_name = ANY($2::text[])`,
            [cutoff, found.rows.map((row) => row.name)],
        );
        result.recordsDeleted = deleted.rowCount;
    } catch (err) {
        // The documents are deleted by now, and that is what the run reports. The next run tries again.
        result.recordsError = err;
    }
    return result;
}

async function sweepDocuments({
    yjsPool,
    apiPool,
    apply = false,
    graceDays = 30,
    maxDelete = 100,
    includeSoftDeletedTasks = false,
    now = () => new Date(),
}) {
    if (!Number.isInteger(graceDays) || graceDays < 1) throw new SweepAbort("graceDays must be an integer >= 1");
    if (!Number.isInteger(maxDelete) || maxDelete < 0) throw new SweepAbort("maxDelete must be an integer >= 0");
    const opts = { yjsPool, apiPool, graceDays, includeSoftDeletedTasks };

    const rows = await plan({ ...opts, now: now() });
    const summary = summarize(rows);
    const result = { summary, deleted: 0 };
    if (!apply) return result;

    const first = rows.filter((r) => DELETABLE.has(r.verdict)).map((r) => r.name);
    if (first.length > maxDelete) {
        throw new SweepAbort(
            `${first.length} documents are deletable, above --max-delete ${maxDelete}. Nothing was deleted. ` +
                "Read the dry-run report; if it is right, raise --max-delete.",
        );
    }
    if (first.length === 0) return result;

    // Second, independent pass right before the delete; only documents both
    // passes agree on are removed.
    const at = now();
    const second = new Set(
        (await plan({ ...opts, now: at })).filter((r) => DELETABLE.has(r.verdict)).map((r) => r.name),
    );
    const names = first.filter((n) => second.has(n));
    if (names.length === 0) return result;

    const cutoff = new Date(at.getTime() - graceDays * DAY_MS);
    const client = await yjsPool.connect();
    try {
        await client.query("BEGIN");
        const res = await client.query(
            "DELETE FROM yjs_documents WHERE document_name = ANY($1::text[]) AND updated_at < $2",
            [names, cutoff],
        );
        if (res.rowCount > names.length) {
            await client.query("ROLLBACK");
            throw new SweepAbort("delete matched more rows than planned; rolled back");
        }
        await client.query("COMMIT");
        result.deleted = res.rowCount;
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
    return result;
}

// ---- connections / CLI plumbing ------------------------------------------

// Env for one connection. The parent lookups (`API_PG_*`) fall back to the
// document store's `PG_*`, which is right when both live in one database
// (docker-compose). A dry run, and every parent lookup, runs on a session
// Postgres itself forces read-only.
export function poolConfig(env, { prefix, readOnly }) {
    const get = (k) => (prefix ? (env[`${prefix}PG_${k}`] ?? env[`PG_${k}`]) : env[`PG_${k}`]);
    const host = get("HOST") || "pg";
    const password = get("PASSWORD");
    if (!password) throw new SweepAbort(prefix ? `${prefix}PG_PASSWORD and PG_PASSWORD are both unset` : "PG_PASSWORD is unset");
    const rootCert = get("SSLROOTCERT");
    return {
        host,
        port: parseInt(get("PORT") || "5432", 10),
        database: get("DATABASE") || "origin",
        user: get("USER") || "postgres",
        password,
        ssl: pgSslConfig({ sslmode: get("SSLMODE"), host, rootCert: rootCert ? readFileSync(rootCert, "utf8") : undefined }),
        max: 2,
        options: `-c statement_timeout=120000${readOnly ? " -c default_transaction_read_only=on" : ""}`,
    };
}

export function parseArgs(argv) {
    const out = { apply: false, graceDays: 30, maxDelete: 100, includeSoftDeletedTasks: false, help: false };
    const intArg = (flag, v) => {
        if (!/^[0-9]+$/.test(v ?? "")) throw new SweepAbort(`${flag} needs a non-negative integer`);
        return parseInt(v, 10);
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--delete") out.apply = true;
        else if (a === "--include-soft-deleted-tasks") out.includeSoftDeletedTasks = true;
        else if (a === "--grace-days") out.graceDays = intArg(a, argv[++i]);
        else if (a === "--max-delete") out.maxDelete = intArg(a, argv[++i]);
        else if (a === "--help" || a === "-h") out.help = true;
        else throw new SweepAbort(`unknown argument: ${a}`);
    }
    return out;
}

export function makePools(env, { apply }) {
    const yjsPool = new Pool(poolConfig(env, { prefix: "", readOnly: !apply }));
    const apiPool = new Pool(poolConfig(env, { prefix: "API_", readOnly: true }));
    return { yjsPool, apiPool };
}
