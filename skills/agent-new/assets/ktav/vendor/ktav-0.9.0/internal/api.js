// Shared TypeScript surface for all runtime entrypoints (node/web/bundler).
// wasm-bindgen emits its own `.d.ts` with `any`-ish signatures; this file
// is the canonical public typing layered on top.
/**
 * Typed error thrown by every public Ktav operation. `message` is
 * the core's own rendering, taken verbatim from the envelope's own
 * `message` field — the raw ten-field JSON envelope is kept on the
 * `envelope` member and typed fields too, but `message` itself is
 * never reassembled from them.
 */
export class KtavError extends Error {
    error;
    reason;
    line;
    line_text;
    /** Byte offsets into the UTF-8 source (not UTF-16 code units).
     *  Convert before LSP / UTF-16 use. */
    span;
    /** Exact decoded key segments — never a joined string. */
    path;
    body;
    canonical;
    spec_section;
    /** Raw ten-field envelope, for programmatic inspection. */
    envelope;
    constructor(env, message) {
        super(message ?? env.message ?? describeEnvelope(env));
        this.name = "KtavError";
        this.error = env.error;
        this.reason = env.reason;
        this.line = env.line;
        this.line_text = env.line_text;
        this.span = env.span;
        this.path = env.path;
        this.body = env.body;
        this.canonical = env.canonical;
        this.spec_section = env.spec_section;
        this.envelope = env;
    }
}
/** Fallback rendering for a pre-0.8.0 envelope with no `message` field. */
function describeEnvelope(env) {
    if (env.error === "Message")
        return "Ktav error";
    if (env.error === "Unrepresentable" || env.error === "UnrepresentableAt") {
        // Display only — the `path` member stays an array.
        const at = env.path !== null && env.path.join(".") !== ""
            ? ` at path ${env.path.join(".")}`
            : "";
        return `Ktav cannot represent ${env.reason}${at}`;
    }
    if (env.error === "InvalidUtf8") {
        return env.spec_section !== null
            ? `Ktav input is not valid UTF-8 (${env.spec_section})`
            : "Ktav input is not valid UTF-8";
    }
    if (env.line !== null) {
        return env.body !== null
            ? `Ktav parse error ${env.error} at line ${env.line}: ${env.body}`
            : `Ktav parse error ${env.error} at line ${env.line}`;
    }
    return `Ktav parse error ${env.error}`;
}
const ENVELOPE_KEYS = [
    "error", "reason", "line", "line_text", "span", "path", "body", "canonical", "spec_section",
];
function parseEnvelope(raw) {
    let v;
    try {
        v = JSON.parse(raw);
    }
    catch {
        return null;
    }
    if (v === null || typeof v !== "object" || Array.isArray(v))
        return null;
    const obj = v;
    for (const k of ENVELOPE_KEYS) {
        if (!(k in obj))
            return null;
    }
    return obj;
}
const MESSAGE_ENVELOPE = {
    error: "Message",
    reason: null,
    line: null,
    line_text: null,
    span: null,
    path: null,
    body: null,
    canonical: null,
    spec_section: null,
};
/** Build a `KtavError` with an all-null `Message` envelope and readable text. */
export function ktavMessageError(text) {
    return new KtavError(MESSAGE_ENVELOPE, text);
}
/**
 * Normalize any thrown value into a typed error. `KtavError` instances
 * pass through; Errors whose `message` parses as an envelope JSON
 * object (the wire contract of the Rust layer) become `KtavError`s;
 * anything else becomes a `KtavError` with error "Message" carrying the
 * original (or fallback) readable text.
 */
export function toKtavError(cause, fallbackMessage) {
    if (cause instanceof KtavError)
        return cause;
    if (cause instanceof Error) {
        const env = parseEnvelope(cause.message);
        if (env !== null)
            return new KtavError(env);
        return new KtavError(MESSAGE_ENVELOPE, fallbackMessage ?? cause.message);
    }
    return new KtavError(MESSAGE_ENVELOPE, fallbackMessage ?? String(cause));
}
//# sourceMappingURL=api.js.map