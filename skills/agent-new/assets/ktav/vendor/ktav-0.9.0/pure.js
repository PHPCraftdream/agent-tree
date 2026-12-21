// Pure-TypeScript entrypoint — the parser + writer halves of the
// backend are implemented in TypeScript (ts/pure/*) with zero native,
// WASM, FFI, Node-builtin or subprocess dependencies; safe to load in
// any browser or JS runtime. Input text is converted with the standard
// global `TextEncoder` only, so every byte offset in an error envelope
// indexes the UTF-8 encoding of the input string — same contract as the
// native backends.
import { parse, parseText } from "./pure/parse.js";
import { jsToV } from "./pure/ktavvalue.js";
import { renderPretty } from "./pure/writer.js";
import { emitCanonicalJs, canonicalFromSourceText } from "./pure/canonical.js";
import { formatText } from "./pure/formatter.js";
import { editValueSource, editValueSegmentsSource } from "./pure/edit.js";
import { insertValueSource, insertValueSegmentsSource, removeValueSource, removeValueSegmentsSource, renameKeySource, renameKeySegmentsSource } from "./pure/edit/mutate.js";
import { ktavMessageError, toKtavError } from "./internal/api.js";
export { KtavError, ktavMessageError, toKtavError } from "./internal/api.js";
export function loads(s) {
    try {
        return parseText(s);
    }
    catch (e) {
        throw toKtavError(e);
    }
}
/**
 * Raw-byte entry: parse a Uint8Array as UTF-8 Ktav text without any
 * TextEncoder re-encoding step. The 0.8.1 conformance corpus's
 * invalid_utf8/ fixtures are only meaningful if the parser receives
 * the exact bytes; `loads` cannot express that (its input is already
 * a JS string). Throws KtavError with error === "InvalidUtf8" for
 * invalid input, before any grammar diagnosis (§6.15).
 */
export function loadsBytes(bytes) {
    try {
        return parse(bytes, {});
    }
    catch (e) {
        throw toKtavError(e);
    }
}
export function loadsStrict(s) {
    try {
        return parseText(s, { strict: true });
    }
    catch (e) {
        throw toKtavError(e);
    }
}
export function dumps(obj) {
    if (obj === null || typeof obj !== "object") {
        throw ktavMessageError("top-level Ktav document must be an object or array");
    }
    try {
        return renderPretty(jsToV(obj), false);
    }
    catch (e) {
        throw toKtavError(e);
    }
}
export function stringifyForceStrings(obj) {
    if (obj === null || typeof obj !== "object") {
        throw ktavMessageError("top-level Ktav document must be an object or array");
    }
    try {
        return renderPretty(jsToV(obj), true);
    }
    catch (e) {
        throw toKtavError(e);
    }
}
export function format(s) {
    try {
        return formatText(s);
    }
    catch (e) {
        throw toKtavError(e);
    }
}
export function emitCanonical(obj) {
    if (obj === null || typeof obj !== "object") {
        throw ktavMessageError("top-level Ktav document must be an object or array");
    }
    try {
        return emitCanonicalJs(obj);
    }
    catch (e) {
        throw toKtavError(e);
    }
}
export function canonicalFromSource(s) {
    try {
        return canonicalFromSourceText(s);
    }
    catch (e) {
        throw toKtavError(e);
    }
}
export function insertValue(source, path, value) { try {
    return insertValueSource(source, path, value);
}
catch (e) {
    throw toKtavError(e);
} }
export function insertValueSegments(source, segments, value) { try {
    return insertValueSegmentsSource(source, segments, value);
}
catch (e) {
    throw toKtavError(e);
} }
export function removeValue(source, path) { try {
    return removeValueSource(source, path);
}
catch (e) {
    throw toKtavError(e);
} }
export function removeValueSegments(source, segments) { try {
    return removeValueSegmentsSource(source, segments);
}
catch (e) {
    throw toKtavError(e);
} }
export function renameKey(source, path, newKey) { try {
    return renameKeySource(source, path, newKey);
}
catch (e) {
    throw toKtavError(e);
} }
export function renameKeySegments(source, segments, newKey) { try {
    return renameKeySegmentsSource(source, segments, newKey);
}
catch (e) {
    throw toKtavError(e);
} }
export function editValue(source, path, replacement) {
    try {
        return editValueSource(source, path, replacement);
    }
    catch (e) {
        throw toKtavError(e);
    }
}
export function editValueSegments(source, segments, replacement) {
    try {
        return editValueSegmentsSource(source, segments, replacement);
    }
    catch (e) {
        throw toKtavError(e);
    }
}
//# sourceMappingURL=pure.js.map