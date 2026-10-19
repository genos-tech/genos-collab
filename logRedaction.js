// Mask secrets and email addresses in every log line (MIP-622).
//
// Logs leave our systems: Railway keeps them, and anything it keeps can be
// read without breaching us. So logger.js runs its finished line, stack
// included, through redact(). It masks values by their shape, so it's a net,
// not the fix: call sites still shouldn't log an email or content.
//
// A port of genos-api's apis/log_redaction.py (genos-sockets has a copy).
// All three are tested against the same cases in log_redaction_cases.json,
// so change them together. The Python module's docstring explains each rule.

export const MASK = "[REDACTED]";
export const EMAIL_MASK = "[EMAIL]";

const SECRET_NAMES =
    "(?:access|refresh|id|auth|api|csrf|session)?[_-]?token" +
    "|password|passwd|secret|client[_-]?secret|api[_-]?key|apikey" +
    "|authorization|cookie|private[_-]?key|signature";

// A run of letters and nothing else: prose, not a credential.
const PLAIN_WORD = "[A-Za-z]+(?![A-Za-z0-9._~+/=-])";

const SCHEME = new RegExp(
    // Not a plain word after it ("Bearer authentication failed").
    `\\b(Bearer|ApiKey|Basic)(\\s+)(?!${PLAIN_WORD})[A-Za-z0-9._~+/=-]{12,}`,
    "gi",
);

const QUOTED = `"(?!\\[REDACTED\\])[^"]*"|'(?!\\[REDACTED\\])[^']*'`;
const BARE = `(?!\\[REDACTED\\]|(?:Bearer|ApiKey|Basic)\\s)[^\\s"'&,;}\\]]+`;
const NAME = `["']?\\b(?:${SECRET_NAMES})\\b["']?`;

// A quoted value after `=` or `:` is always a value.
const NAMED_QUOTED = new RegExp(`(${NAME}\\s*[:=]\\s*)(?:${QUOTED})`, "gi");
// A bare one only in the shapes logs and URLs use: `token=abc`, or
// `secret: abc` but not `api_key:<id>` or "missing secret: set X".
const NAMED_BARE = new RegExp(
    `(${NAME}=)${BARE}|(${NAME}:\\s+)(?!${PLAIN_WORD})${BARE}`,
    "gi",
);

const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;

const PREFIXED = new RegExp(
    "\\b(?:(?:gnos|ghp|gho|ghu|ghs|ghr|github_pat|sk|rk|whsec|xox[abprs]|aks|vci)[_-]" +
        "[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{30,})",
    "g",
);

// Only from the start of a run: unanchored, a long run with no `@` is
// retried from every position.
const EMAIL =
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

const LONG = new RegExp(
    "(?<![A-Za-z0-9_+-])" +
        "(?=[A-Za-z0-9_+-]*[0-9])(?=[A-Za-z0-9_+-]*[a-z])(?=[A-Za-z0-9_+-]*[A-Z])" +
        "[A-Za-z0-9_+-]{32,}={0,2}",
    "g",
);

function maskNamed(match, ...groups) {
    const name = groups.find((group) => typeof group === "string");
    const value = match.slice(name.length);
    const quote = value[0] === "'" || value[0] === '"' ? value[0] : "";
    return `${name}${quote}${MASK}${quote}`;
}

/** `text` with every secret- or email-shaped substring masked. */
export function redact(text) {
    if (!text) return text;
    // The scheme first, so the rules after it see `Bearer [REDACTED]`
    // rather than half a token.
    return text
        .replace(SCHEME, `$1$2${MASK}`)
        .replace(NAMED_QUOTED, maskNamed)
        .replace(NAMED_BARE, maskNamed)
        .replace(JWT, MASK)
        .replace(PREFIXED, MASK)
        .replace(EMAIL, EMAIL_MASK)
        .replace(LONG, MASK);
}
