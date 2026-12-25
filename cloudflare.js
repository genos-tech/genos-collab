// Cloudflare's published ranges, for finding the visitor's address behind it (MIP-3088).
//
// The same rule as genos-sockets' `utils/cloudflare.py` and genos-api's
// `origin/middleware/real_client_ip.py`: Cloudflare puts the visitor's address
// in `CF-Connecting-IP`, and that header is believed only when the peer our own
// proxy saw is inside a published Cloudflare range. Anything else leaves the
// address as it was. It is used only with `TRUST_CLOUDFLARE_IP=1`: set that
// only when every connection comes through our own Cloudflare zone.
//
// The list is https://www.cloudflare.com/ips-v4 and `ips-v6`;
// `scripts/check-cloudflare-ranges.mjs` compares it with the live one. This
// module only judges the values it is given and logs nothing.

import { BlockList, isIP } from "node:net";

export const CLOUDFLARE_RANGES = [
    // https://www.cloudflare.com/ips-v4
    "173.245.48.0/20",
    "103.21.244.0/22",
    "103.22.200.0/22",
    "103.31.4.0/22",
    "141.101.64.0/18",
    "108.162.192.0/18",
    "190.93.240.0/20",
    "188.114.96.0/20",
    "197.234.240.0/22",
    "198.41.128.0/17",
    "162.158.0.0/15",
    "104.16.0.0/13",
    "104.24.0.0/14",
    "172.64.0.0/13",
    "131.0.72.0/22",
    // https://www.cloudflare.com/ips-v6
    "2400:cb00::/32",
    "2606:4700::/32",
    "2803:f800::/32",
    "2405:b500::/32",
    "2405:8100::/32",
    "2a06:98c0::/29",
    "2c0f:f248::/32",
];

const networks = new BlockList();
for (const range of CLOUDFLARE_RANGES) {
    const [address, prefix] = range.split("/");
    networks.addSubnet(address, Number(prefix), address.includes(":") ? "ipv6" : "ipv4");
}

/** An IPv4-mapped IPv6 address is matched against the IPv4 ranges too. */
export function isCloudflareAddress(value) {
    const address = String(value ?? "").trim();
    const family = isIP(address);
    return family !== 0 && networks.check(address, `ipv${family}`);
}

/** The visitor's address when `lastHop` is Cloudflare, else null. */
export function visitorAddress(lastHop, connectingIp) {
    if (!isCloudflareAddress(lastHop)) return null;
    // One plain address only: a list, a port or a name is not what Cloudflare sends.
    const visitor = String(connectingIp ?? "").trim();
    return isIP(visitor) ? visitor : null;
}
