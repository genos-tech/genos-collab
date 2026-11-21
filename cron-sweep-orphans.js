// Scheduled run of the orphan sweep (MIP-1823). Railway starts
// `node cron-sweep-orphans.js` once a day on the `collab-orphan-sweep` cron
// service. The same sweep as `npm run sweep:orphans` (see the README, "Orphan
// sweep"), with the switch and the log a cron needs.
//
// DRY RUN unless COLLAB_SWEEP_DELETE is "1" or "true". The switch is off on
// the service by default: a dry run only reads and logs counts. Anything else
// in the variable, including a typo, is a dry run too, with a warning.
//
// The log carries counts and id ranges only, the same report the CLI prints:
// never a document name (not even a masked shape), a title or a document's content.
//
// Exit codes match the CLI: 0 done, 2 a guard aborted the run (nothing
// deleted), 1 any other error. A non-zero exit marks the Railway run red.

import { pathToFileURL } from "node:url";
import { formatReport, makePools, SweepAbort, sweep } from "./orphanSweep.js";
import { logger } from "./logger.js";

export const DELETE_SWITCH = "COLLAB_SWEEP_DELETE";

// Same thresholds as the CLI's defaults. They are fixed here on purpose: the
// scheduled run has no flags, so changing a threshold is a reviewed code change.
export const SCHEDULED_OPTIONS = Object.freeze({
    graceDays: 30,
    maxDelete: 100,
    includeSoftDeletedTasks: false,
});

const ON = new Set(["1", "true"]);
const OFF = new Set(["", "0", "false"]);

// Returns { apply, unrecognised }. Only "1" or "true" (any case, surrounding
// spaces ignored) turns on delete. Unset, empty, "0" and "false" are the off
// switch. Anything else is treated as off and flagged, so a typo cannot delete.
export function readDeleteSwitch(env) {
    const raw = (env[DELETE_SWITCH] ?? "").trim().toLowerCase();
    if (ON.has(raw)) return { apply: true, unrecognised: false };
    if (OFF.has(raw)) return { apply: false, unrecognised: false };
    return { apply: false, unrecognised: true };
}

// One scheduled pass. `deps` is for tests: the real sweep and pools by default.
export async function runScheduledSweep(env = process.env, deps = {}) {
    const { sweepFn = sweep, makePoolsFn = makePools, log = logger, now } = deps;
    const { apply, unrecognised } = readDeleteSwitch(env);
    const mode = apply ? "DELETE" : "dry-run";
    if (unrecognised) {
        log.warn(`${DELETE_SWITCH} is set to an unrecognised value: running as a dry run. Use 1 to delete, or unset it.`);
    }

    let yjsPool;
    let apiPool;
    try {
        ({ yjsPool, apiPool } = makePoolsFn(env, { apply }));
        const { summary, deleted } = await sweepFn({ yjsPool, apiPool, apply, ...SCHEDULED_OPTIONS, ...(now ? { now } : {}) });
        for (const line of formatReport(summary, { apply, ...SCHEDULED_OPTIONS }).split("\n")) {
            log.info(`sweep:orphans ${line}`);
        }
        if (apply) log.info(`sweep:orphans deleted: ${deleted}`);
        else log.info("sweep:orphans dry run: nothing was deleted");
        log.info(`sweep:orphans cron finished ok (mode=${mode})`);
        return 0;
    } catch (err) {
        if (err instanceof SweepAbort) {
            log.error(`sweep:orphans cron aborted (mode=${mode}): ${err.message}`);
            log.error("sweep:orphans nothing was deleted by this run unless a 'deleted:' line was logged above.");
            return 2;
        }
        // Message only, no stack: a connection error can carry connection detail.
        log.error(`sweep:orphans cron failed (mode=${mode}): ${err.name}: ${err.message}`);
        return 1;
    } finally {
        await Promise.allSettled([yjsPool?.end(), apiPool?.end()].filter(Boolean));
    }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
    runScheduledSweep(process.env).then((code) => process.exit(code));
}
