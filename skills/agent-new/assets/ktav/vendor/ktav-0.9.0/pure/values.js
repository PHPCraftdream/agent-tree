// The parser's internal value model and its conversion to JavaScript
// values, matching `rust/src/document/value/value.rs` and the N-API
// read path in `js/crates/napi/src/lib.rs` (`value_to_js` /
// `integer_to_js`).
/** Kind labels used verbatim in `KeyPathConflict` diagnostics
 *  (`build/insert.rs InsertShape for Value`). */
export function kindLabel(v) {
    switch (v.t) {
        case "null":
            return "null";
        case "bool":
            return "bool";
        case "int":
            return "integer";
        case "float":
            return "float";
        case "string":
            return "string";
        case "array":
            return "array";
        case "object":
            return "object";
    }
}
export function isObjectV(v) {
    return v.t === "object";
}
export function newObjectV() {
    return { t: "object", v: new Map() };
}
/** Empty-string String scalar (`Value::String("")`). */
export function emptyStringV() {
    return { t: "string", v: "" };
}
/**
 * Integer decimal string → JS value, `integer_to_js` exactly:
 * - fits in i64 AND within ±(1 << 53) inclusive → `number`;
 * - anything else the parser can produce (i64-bounded) → `BigInt`.
 * (The i128 / `BigInt(str)` branches of the Rust helper are defensive
 * — the owned parser never stores wider integers — and BigInt handles
 * them identically should the writer task widen the domain.)
 */
function integerToJs(dec) {
    const v = BigInt(dec);
    const lim = 1n << 53n;
    if (v >= -lim && v <= lim)
        return Number(v);
    return v;
}
/**
 * Convert to the public `KtavValue` shape. Objects are plain objects
 * (with `Object.prototype`, matching napi `Object::new`) whose own
 * properties are DEFINED in insertion order — `defineProperty` (like
 * napi `set_property`) never triggers the `__proto__` setter, so a
 * key literally named `__proto__` stays an own data property.
 *
 * The traversal is an EXPLICIT STACK (no recursion): a deeply nested
 * block tree has no depth limit, so recursive conversion could
 * overflow the JS call stack. Children tasks are pushed in REVERSE
 * order, so each `defineProperty` runs in document order and the own-
 * property insertion order matches the recursive version byte-for-
 * byte.
 */
export function toJs(v) {
    const rootSlot = { value: null };
    const stack = [{ t: "emitRoot", v, slot: rootSlot }];
    while (stack.length > 0) {
        const task = stack.pop();
        const cur = task.v;
        let converted;
        switch (cur.t) {
            case "null":
                converted = null;
                break;
            case "bool":
                converted = cur.v;
                break;
            case "int":
                converted = integerToJs(cur.v);
                break;
            case "float":
                converted = Number(cur.v);
                break;
            case "string":
                converted = cur.v;
                break;
            case "array": {
                const arr = new Array(cur.v.length);
                for (let i = cur.v.length - 1; i >= 0; i--) {
                    stack.push({ t: "emit", v: cur.v[i], out: arr, key: i });
                }
                converted = arr;
                break;
            }
            case "object": {
                const out = {};
                for (const [k] of cur.v) {
                    // Pre-define every key to FIX the own-property
                    // insertion order before the (reversed) children
                    // run; the emit tasks overwrite the values.
                    Object.defineProperty(out, k, {
                        value: null,
                        writable: true,
                        enumerable: true,
                        configurable: true,
                    });
                }
                const entries = Array.from(cur.v.entries());
                for (let i = entries.length - 1; i >= 0; i--) {
                    stack.push({ t: "emit", v: entries[i][1], out, key: entries[i][0] });
                }
                converted = out;
                break;
            }
        }
        if (task.t === "emitRoot") {
            task.slot.value = converted;
        }
        else if (Array.isArray(task.out)) {
            task.out[task.key] = converted;
        }
        else {
            // Plain data-property write on a pre-defined key: never the
            // `__proto__` setter, own-property order preserved.
            task.out[task.key] = converted;
        }
    }
    return rootSlot.value;
}
//# sourceMappingURL=values.js.map