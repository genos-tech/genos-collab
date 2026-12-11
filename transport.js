// Which hops may be plaintext, and the Postgres TLS options (MIP-621).
//
// Same rules as genos-api's `_is_private_host` / `_validate_transport`, so
// the two services agree on what "private" means. Kept out of server.js so
// they can be tested without booting it.

import net from "node:net";

const PRIVATE_RANGES = new net.BlockList();
PRIVATE_RANGES.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_RANGES.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_RANGES.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_RANGES.addSubnet("169.254.0.0", 16, "ipv4");
PRIVATE_RANGES.addSubnet("fc00::", 7, "ipv6");
PRIVATE_RANGES.addSubnet("fe80::", 10, "ipv6");

const normalize = (host) =>
    String(host || "")
        .replace(/^\[|\]$/g, "")
        .toLowerCase()
        .replace(/\.$/, "");

// Traffic that never leaves this machine. An empty host or a path is a Unix
// socket.
export function isLoopback(host) {
    const h = normalize(host);
    if (h === "" || h === "localhost" || h.startsWith("/")) return true;
    if (net.isIPv4(h)) return h.startsWith("127.");
    if (net.isIPv6(h)) return h === "::1";
    return false;
}

// Reached only over a private network: loopback, a private IP, a Railway
// private domain (`*.railway.internal`, WireGuard-encrypted between
// services), or a single-label name such as a docker-compose service
// (`api`, `pg`), which public DNS can't resolve.
export function isPrivateHost(host) {
    const h = normalize(host);
    if (isLoopback(h) || h.endsWith(".railway.internal")) return true;
    const family = net.isIP(h);
    if (family) return PRIVATE_RANGES.check(h, family === 4 ? "ipv4" : "ipv6");
    return !h.includes(".");
}

// Loopback or a compose service name: where plaintext Postgres is allowed.
// Not every private host: Railway's Postgres is `postgres.railway.internal`,
// and that connection is required to be TLS.
const isLocalDev = (host) => {
    const h = normalize(host);
    return isLoopback(h) || (!net.isIP(h) && !h.includes("."));
};

const MODES = ["disable", "require", "verify-ca", "verify-full"];

// node-postgres `ssl` for a libpq-style `sslmode` (default `require`).
// Throws on a value it can't honour; the caller turns that into a refusal
// to start. `prefer` / `allow` are refused rather than mapped: both fall
// back to plaintext, which is what this exists to stop.
export function pgSslConfig({ sslmode, host, rootCert }) {
    const mode = (sslmode || "require").trim().toLowerCase();
    if (!MODES.includes(mode)) {
        throw new Error(`PG_SSLMODE=${sslmode} is not one of ${MODES.join(", ")}.`);
    }
    if (mode === "disable") {
        if (!isLocalDev(host)) {
            throw new Error(
                `PG_SSLMODE=disable to ${host}, which is not loopback or a compose ` +
                    "service. Postgres must be reached over TLS."
            );
        }
        return false;
    }
    // libpq's `require`: encrypted, certificate not checked. The verify-* modes check it.
    // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification
    if (mode === "require") return { rejectUnauthorized: false };
    const ssl = { rejectUnauthorized: true };
    if (rootCert) ssl.ca = rootCert;
    // verify-ca checks the chain only, as libpq does.
    if (mode === "verify-ca") ssl.checkServerIdentity = () => undefined;
    return ssl;
}
