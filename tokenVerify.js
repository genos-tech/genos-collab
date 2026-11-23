// Verifies a client's session token during the HS256 -> RS256 transition (MIP-2243).
//
// genos-api signs with `JWT_SIGNING_ALGORITHM` (HS256 until the cutover, then
// RS256). This service only has to VERIFY, so once the window is over it holds
// the public key and no shared secret: a compromise here can no longer mint a
// session for any user.
//
// The key is chosen by the token's `alg` header, then ONLY that algorithm is
// allowed, so a token can never pick a weaker check:
//   HS256  needs `secret` and `acceptHs256` (default on; set JWT_ACCEPT_HS256=false at the end
//          of the window, and a token forged with the old shared secret is refused)
//   RS256  needs `publicKey` (PEM). The public key is never used as an HMAC secret.
// Anything else (`none`, HS512, ...) is refused.

import jwt from "jsonwebtoken";

export function normalizePem(value) {
    // Railway variables are often one line with literal `\n`.
    return (value || "").replace(/\\n/g, "\n").trim();
}

export function parseBoolDefaultTrue(value) {
    return !["0", "false", "no", "off"].includes(String(value ?? "true").trim().toLowerCase());
}

export function makeTokenVerifier({ secret = "", publicKey = "", acceptHs256 = true } = {}) {
    const pem = normalizePem(publicKey);
    const hsSecret = acceptHs256 ? secret || "" : "";
    if (!hsSecret && !pem) {
        throw new Error("no way to verify a token: set JWT_PUBLIC_KEY, or JWT_SECRET with JWT_ACCEPT_HS256 on");
    }
    return function verifyToken(token) {
        const decoded = jwt.decode(token, { complete: true });
        const alg = decoded && decoded.header && decoded.header.alg;
        if (alg === "HS256" && hsSecret) {
            return jwt.verify(token, hsSecret, { algorithms: ["HS256"] });
        }
        if (alg === "RS256" && pem) {
            return jwt.verify(token, pem, { algorithms: ["RS256"] });
        }
        throw new Error("token algorithm not accepted");
    };
}
