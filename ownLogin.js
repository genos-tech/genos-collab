// The note server's own database login: only the rights it needs (MIP-3828).
//
// The server stores its documents in the database genos-api uses, but needs little of the rest: the
// two tables of its own, and a few columns that tell whether the note or task of a document still
// exists. With a login of its own it can read nothing else: no accounts, chats, files or keys, and
// no body of a note or task outside the stored documents.
//
//   PG_HOST=... PG_USER=<owner> PG_PASSWORD=... OWN_LOGIN_PASSWORD=... node ownLogin.js
//
// runs once, as the tables' owner, and again whenever `READS` changes; it can be repeated and also
// sets the password. Then the server gets PG_USER=genos_collab and that password. The way back is
// the old PG_USER and PG_PASSWORD: nothing in the tables changes.

import { pathToFileURL } from "node:url";
import pg from "pg";
import { TABLE as AUTHORS_TABLE } from "./commentAuthors.js";
import { ACTIVITY_TABLE, FAMILIES, poolConfig } from "./orphanSweep.js";

export const ROLE = "genos_collab";

const OWN_TABLES = ["yjs_documents", AUTHORS_TABLE];

// genos-api's tables: the columns the queries in documentForget.js and orphanSweep.js name, no more.
// A new column there needs a line here first, or the server's query is refused.
export const READS = {
    ...Object.fromEntries(
        Object.values(FAMILIES)
            .filter(({ kind }) => kind === "note")
            .map(({ table, idColumn }) => [table, [idColumn]]),
    ),
    [FAMILIES["task-body"].table]: ["task_id", "is_deleted", "title", "reporter_id", "assignee_id"],
    [ACTIVITY_TABLE]: ["task_id", "actor_id", "action_type", "ts_created_at"],
};

/** Makes the login, or brings it back to exactly these rights. `client` is connected as the owner. */
export async function giveOwnLogin(client, password, role = ROLE) {
    if (!password || password.length < 24) throw new Error("the password must have at least 24 characters");
    const name = client.escapeIdentifier(role);
    await client.query("BEGIN");
    try {
        const { rowCount } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
        if (!rowCount) await client.query(`CREATE ROLE ${name}`);
        await client.query(
            `ALTER ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${client.escapeLiteral(password)}`,
        );
        // Start from nothing, so that a right taken out of this file is taken away too.
        await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${name}`);
        await client.query(`GRANT USAGE ON SCHEMA public TO ${name}`);
        for (const table of OWN_TABLES) await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${name}`);
        for (const [table, columns] of Object.entries(READS)) {
            await client.query(`GRANT SELECT (${columns.join(", ")}) ON ${table} TO ${name}`);
        }
        await client.query("COMMIT");
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    const client = new pg.Client(poolConfig(process.env, { prefix: "", readOnly: false }));
    await client.connect();
    try {
        await giveOwnLogin(client, process.env.OWN_LOGIN_PASSWORD);
        console.log(`login ${ROLE}: ready`);
    } finally {
        await client.end();
    }
}
