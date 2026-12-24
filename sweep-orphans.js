// CLI for orphanSweep.js (MIP-812): `npm run sweep:orphans -- [flags]`.
// Dry run unless --delete is given. See the README, "Orphan sweep".

import { SweepAbort, formatReport, makePools, parseArgs, sweep } from "./orphanSweep.js";

const USAGE = `usage: node sweep-orphans.js [--delete] [--grace-days N] [--max-delete N] [--include-soft-deleted-tasks]

  (no flags)                     dry run: print counts, delete nothing
  --delete                       actually delete the orphaned documents
  --grace-days N                 a document must be idle this long (default 30)
  --max-delete N                 abort the whole run above N deletions (default 100)
  --include-soft-deleted-tasks   also delete task bodies of tasks soft-deleted
                                 longer ago than the grace (default: report only)

Connection: PG_* for yjs_documents (as server.js). Parent lookups use API_PG_*
(HOST PORT DATABASE USER PASSWORD SSLMODE SSLROOTCERT), each falling back to PG_*.`;

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log(USAGE);
        return 0;
    }
    const { yjsPool, apiPool } = makePools(process.env, { apply: args.apply });
    try {
        const { summary, deleted, recordsError, recordsDeleted } = await sweep({ yjsPool, apiPool, ...args });
        console.log(formatReport(summary, args));
        if (args.apply) console.log(`deleted: ${deleted}`);
        else if (summary.wouldDelete > 0) console.log("dry run: nothing was deleted. Re-run with --delete to remove the rows counted above.");
        if (recordsError) console.error(`the comment author records of deleted documents were left: ${recordsError.message}`);
        else if (recordsDeleted) console.log(`comment author records of deleted documents removed: ${recordsDeleted}`);
        return 0;
    } finally {
        await Promise.allSettled([yjsPool.end(), apiPool.end()]);
    }
}

main().then(
    (code) => process.exit(code),
    (err) => {
        // Message only: no stack, so no connection detail leaks into a log.
        console.error(`sweep aborted: ${err instanceof SweepAbort ? err.message : `${err.name}: ${err.message}`}`);
        console.error("nothing was deleted by this run unless a 'deleted:' line was printed above.");
        process.exit(err instanceof SweepAbort ? 2 : 1);
    },
);
