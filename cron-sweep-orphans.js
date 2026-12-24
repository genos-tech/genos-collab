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
// Each run reports started / succeeded / failed to genos-api (MIP-1858), so a run
// that stops is alerted as missed. See reportHeartbeat.
//
// Exit codes match the CLI: 0 done, 2 a guard aborted the run (nothing
// deleted), 1 any other error. A non-zero exit marks the Railway run red.

import { pathToFileURL } from "node:url";
import { formatReport, makePools, SweepAbort, sweep } from "./orphanSweep.js";
import { logger } from "./logger.js";

export const DELETE_SWITCH = "COLLAB_SWEEP_DELETE";

// The heartbeat (MIP-1858). This run is not a Django command, so it cannot write a CronHeartbeat row:
// it reports each phase to genos-api's external-cron endpoint, which records it and raises the
// missed-run alert when the reports stop. The name must match `ops_alerts.EXTERNAL_CRONS` in genos-api.
export const HEARTBEAT_NAME = "collab-orphan-sweep";
export const HEARTBEAT_TOKEN_ENV = "EXTERNAL_CRON_HEARTBEAT_TOKEN";
const HEARTBEAT_TIMEOUT_MS = 15_000;
// A fresh cron container can have no working route out for its first seconds, and the production run
// of 2026-11-22 timed out on both reports. Each report is tried a few times, a pause between tries.
export const HEARTBEAT_RETRY_DELAYS_MS = Object.freeze([3_000, 8_000]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What failed, never the URL or the token: the error's name plus the network error code when there
// is one (ETIMEDOUT, ENETUNREACH, ENOTFOUND, UND_ERR_CONNECT_TIMEOUT), so the log says which kind.
function describeError(err) {
    const code = err?.cause?.code ?? err?.code;
    return `${err?.name ?? "error"}${typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? ` (${code})` : ""}`;
}

// Reports one phase ("started" | "succeeded" | "failed") to genos-api. Best effort, never throws, and
// returns whether it arrived: a heartbeat that does not arrive is a warning, and the run's own exit
// code is decided by the sweep alone. The log names what was missing, never the token or the URL.
// A network error or a 5xx is retried; any other answer (404 wrong token, 400) is final.
export async function reportHeartbeat(
    env,
    phase,
    { error, fetchFn = fetch, log = logger, delays = HEARTBEAT_RETRY_DELAYS_MS, sleepFn = sleep } = {},
) {
    const base = (env.DJANGO_BASE_URL ?? "").trim().replace(/\/+$/, "");
    const token = (env[HEARTBEAT_TOKEN_ENV] ?? "").trim();
    if (!base || !token) {
        const missing = base ? HEARTBEAT_TOKEN_ENV : "DJANGO_BASE_URL";
        log.warn(`sweep:orphans heartbeat ${phase} not sent: ${missing} is unset`);
        return false;
    }
    const body = JSON.stringify(error === undefined ? { phase } : { phase, error });
    const attempts = delays.length + 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        let failure;
        try {
            const res = await fetchFn(`${base}/health/cron/${HEARTBEAT_NAME}/`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                body,
                // A redirect is not followed: the token must not go to wherever it points.
                redirect: "error",
                signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
            });
            if (res.ok) return true;
            if (res.status < 500) {
                log.warn(`sweep:orphans heartbeat ${phase} refused: HTTP ${res.status}`);
                return false;
            }
            failure = `HTTP ${res.status}`;
        } catch (err) {
            failure = describeError(err);
        }
        if (attempt === attempts) {
            log.warn(`sweep:orphans heartbeat ${phase} not sent after ${attempts} tries: ${failure}`);
            return false;
        }
        log.warn(`sweep:orphans heartbeat ${phase} try ${attempt} of ${attempts} failed: ${failure}`);
        await sleepFn(delays[attempt - 1]);
    }
    return false;
}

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
    const { sweepFn = sweep, makePoolsFn = makePools, log = logger, now, fetchFn, sleepFn } = deps;
    const beat = (phase, extra) => reportHeartbeat(env, phase, { fetchFn, sleepFn, log, ...extra });
    const { apply, unrecognised } = readDeleteSwitch(env);
    const mode = apply ? "DELETE" : "dry-run";
    if (unrecognised) {
        log.warn(`${DELETE_SWITCH} is set to an unrecognised value: running as a dry run. Use 1 to delete, or unset it.`);
    }
    await beat("started");

    let yjsPool;
    let apiPool;
    try {
        ({ yjsPool, apiPool } = makePoolsFn(env, { apply }));
        const { summary, deleted, recordsError, recordsDeleted } = await sweepFn({ yjsPool, apiPool, apply, ...SCHEDULED_OPTIONS, ...(now ? { now } : {}) });
        for (const line of formatReport(summary, { apply, ...SCHEDULED_OPTIONS }).split("\n")) {
            log.info(`sweep:orphans ${line}`);
        }
        if (recordsError) log.warn(`sweep:orphans left the comment author records of deleted documents (${recordsError instanceof SweepAbort ? recordsError.message : (recordsError.code ?? recordsError.name)})`);
        if (recordsDeleted) log.info(`sweep:orphans comment author records of deleted documents removed: ${recordsDeleted}`);
        if (apply) log.info(`sweep:orphans deleted: ${deleted}`);
        else log.info("sweep:orphans dry run: nothing was deleted");
        log.info(`sweep:orphans cron finished ok (mode=${mode})`);
        await beat("succeeded");
        return 0;
    } catch (err) {
        // The type only goes to genos-api: a message can quote data.
        const label = err instanceof SweepAbort ? "SweepAbort" : (err?.name ?? "Error");
        if (err instanceof SweepAbort) {
            log.error(`sweep:orphans cron aborted (mode=${mode}): ${err.message}`);
            log.error("sweep:orphans nothing was deleted by this run unless a 'deleted:' line was logged above.");
            await beat("failed", { error: label });
            return 2;
        }
        // Message only, no stack: a connection error can carry connection detail.
        log.error(`sweep:orphans cron failed (mode=${mode}): ${err.name}: ${err.message}`);
        await beat("failed", { error: label });
        return 1;
    } finally {
        await Promise.allSettled([yjsPool?.end(), apiPool?.end()].filter(Boolean));
    }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
    runScheduledSweep(process.env).then((code) => process.exit(code));
}
