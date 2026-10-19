// Structured logger for Railway's log classification.
//
// Railway sets a log line's severity from the STREAM it arrives on: stdout ->
// info, stderr -> error. So raw console.* misclassifies twice here — an
// informational console.log is fine, but console.warn("[collab] denied ...")
// goes to stderr and shows up RED (error) in Railway, while nothing carries a
// real level. Railway does, however, parse a single-line JSON object and
// honour an explicit `level` field ("Logs with a level field will be coloured
// accordingly") — but only reliably on stdout; on stderr it force-converts to
// error. So in JSON mode we emit every level to stdout with an explicit level.
//
// LOG_FORMAT=json turns this on (set it on the Railway service). Unset, local
// dev keeps readable console output with the [collab] prefix and the natural
// stdout/stderr split. Mirrors the JSON shape genos-api/genos-sockets emit so
// all three land in one dashboard identically (level/message/logger/timestamp
// + Railway service/deployment/replica when present).

import { redact } from "./logRedaction.js";

const LOG_FORMAT = (process.env.LOG_FORMAT || "text").toLowerCase();

// Railway injects these at runtime; include them when present so a line is
// self-describing for a cross-service dashboard (omitted locally).
const RAILWAY_CONTEXT = {
    service: "RAILWAY_SERVICE_NAME",
    deployment: "RAILWAY_DEPLOYMENT_ID",
    replica: "RAILWAY_REPLICA_ID",
};

function railwayContext() {
    const ctx = {};
    for (const [field, envVar] of Object.entries(RAILWAY_CONTEXT)) {
        const value = process.env[envVar];
        if (value) ctx[field] = value;
    }
    return ctx;
}

// console.* accepts (message, ...rest) and callers pass Error objects as the
// second arg — fold them all into one string, keeping an Error's stack (which
// JSON.stringify then newline-escapes so the object stays single-line).
function partToString(part) {
    if (part instanceof Error) return part.stack || `${part.name}: ${part.message}`;
    if (typeof part === "string") return part;
    try {
        return JSON.stringify(part);
    } catch {
        return String(part);
    }
}

function emit(level, parts) {
    // Redacted before encoding, so the patterns see the text rather than its
    // JSON escapes (MIP-622; logRedaction.js).
    const message = redact(parts.map(partToString).join(" "));
    if (LOG_FORMAT === "json") {
        const payload = {
            level,
            message,
            logger: "collab",
            timestamp: new Date().toISOString(),
            ...railwayContext(),
        };
        // All levels to stdout: Railway honours the explicit `level` on stdout,
        // but force-stamps stderr as error (which would mis-flag warn/info).
        process.stdout.write(`${JSON.stringify(payload)}\n`);
    } else {
        const line = `[collab] ${message}`;
        if (level === "error") console.error(line);
        else if (level === "warn") console.warn(line);
        else console.log(line);
    }
}

export const logger = {
    info: (...parts) => emit("info", parts),
    warn: (...parts) => emit("warn", parts),
    error: (...parts) => emit("error", parts),
};
