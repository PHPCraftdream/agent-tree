# Ktav runtime and shared layer

Source baseline: task #60, §2 of the portable-memory plan
([portable-memory.md](../design/portable-memory.md)).

## What is shipped

- `skills/agent-new/assets/ktav/` is the shared engine layer for parsing,
  serializing, validating and editing Ktav documents. The installer copies it
  with the `agent-new` skill, and the frozen engine copy (`dev/engine-stable`,
  promoted by `npm run promote`) carries the same tracked files; no
  `node_modules` or user-project dependency is needed at runtime.
- `skills/agent-new/assets/ktav/vendor/ktav-0.9.0/` is the upstream
  `@ktav-lang/ktav@0.9.0` `/pure` entry point and its runtime import closure
  (`pure.js`, `pure/**/*.js`, `internal/api.js`), copied from the official npm
  tarball with only the trailing `//# sourceMappingURL=<basename>.map` line
  (the unterminated last line) removed; executable code is byte-identical.
  `PROVENANCE.json` pins the package, entry, license, tarball hashes, the
  `shippedTransform`, per-file SHA-256 over LF-normalized UTF-8 text for the
  shipped `files` and the original tarball `upstreamFiles`, and its license
  hashes. `LICENSE-MIT` and `LICENSE-APACHE` ship beside it; see
  [third-party notices](../../../THIRD-PARTY-NOTICES.md). The pure runtime uses
  JavaScript globals only (`TextEncoder`, `TextDecoder`, `BigInt`, JSON): no
  native binary, WASM, FFI, subprocess, network or npm dependency.
- Upstream `.js.map` files are intentionally not shipped and no vendored JS
  contains a `sourceMappingURL` comment. Node 20's coverage reporter followed
  the upstream comment: with the map absent it failed with
  `Cannot read properties of null (reading 'sourcesContent')`, and with the
  upstream map present (no `sourcesContent`, `sources` pointing at unshipped
  `../../ts/*.ts`) it failed with `Cannot read properties of undefined
  (reading '0')`. Stripping only the trailer comment keeps coverage autonomous
  while executable code stays untouched. Never add `.js.map` files or restore
  the comment without re-verifying the transform and manifest. Also never
  write a literal sourceMappingURL directive in executed JS (checks and tests
  included): Node 20 scans raw script text, including strings, templates and
  comments, so the checks build the trailer from parts while recreating the
  upstream bytes only in memory.
- Do not write another Ktav parser and do not hand-edit files under `vendor/`.
  Update by re-downloading the official npm tarball as data, replacing the
  listed runtime JS with the same trailer stripped, regenerating
  `PROVENANCE.json` (shipped `files`, restored `upstreamFiles`), then running CI.
  `npm run check:artifacts` verifies `PROVENANCE.json` (metadata including
  `shippedTransform`, both licenses, shipped hashes, upstream hashes after
  restoring the stripped trailer, no unexpected files), that every vendored
  import stays inside the vendored subtree, and that vendored JS contains no
  `sourceMappingURL`.

## Shared API

Import `skills/agent-new/assets/ktav/index.js`:

- `parseKtav(source, { strict, schema } = {})` parses with the vendored entry;
  `strict` rejects lossy scalar spellings (`LossyScalar`), `schema` validates
  the parsed value. Non-string input throws `TypeError`.
- `serializeKtav(value)` renders a new document (`dumps`), and `formatKtav(source)`
  runs the comment-preserving formatter.
- `validateKtav(value, schema)` validates a parsed value and returns it, or
  throws `KtavValidationError` with `code` (`type`, `range`, `enum`,
  `missing_field`, `unknown_field`, `schema`), `path` and a readable message.
  Supported schema types: `object` (`fields`, `required`, `additional`),
  `array` (`items`, `minItems`, `maxItems`), `string` (`minLength`, `maxLength`,
  `oneOf`), `integer` (JS integer or `bigint`, `min`, `max`), `number`
  (finite number, `min`, `max`), `boolean`, `any`, and `nullable: true`.
  Unknown object keys are refused unless `additional` supplies their schema.
- `setKtavValue(source, segments, value, { strict, schema } = {})` validates the
  input document (strict parsing and optional schema, including duplicate and
  unknown fields) before editing, replaces an existing value via source splicing
  (`editValueSegments`) or inserts a new final key into an existing object
  (`insertValueSegments`), then validates the resulting document again. It
  returns the new text; on refusal it throws `KtavError`/`KtavValidationError`
  with an explanation and never writes files.
- `writeKtavFile(filePath, source, options)` validates parse + optional schema
  before touching the target; refuses a symlink or non-regular target; creates a
  fresh exclusive (`wx`) random sibling temporary file, retries `EEXIST` with a
  new name, reuses an existing target's mode (`& 0o777`) or uses private `0o600`
  for a new file, writes and closes it, renames atomically, and removes only
  the temporary file it created if publication fails. Other `lstat`/open errors
  propagate; `options.deps` is an internal test seam for filesystem operations.
- `updateKtavFile(filePath, segments, value, options)` refuses missing,
  symlinked or non-regular targets before reading, validates the input before
  editing, applies `setKtavValue`, and writes only when the text changed; no-op
  updates still enforce strict/schema validation. Any refusal leaves the file
  byte-for-byte unchanged.
- `KtavFileError` (code `unsafe_target`, `missing_target` or `temp_collision`,
  plus `path`) reports refused file targets or publication; `KtavError` is
  re-exported for error checks.

## Observed library behavior and rules

The rules below are covered by tests on the existing CI matrix (Ubuntu/Windows,
Node 18.17/20/22/24) with no network or native addon required:

- Comments are whole-line `##` comments (trimmed line prefix); they are ignored
  by parsing, preserved by `formatKtav` and by successful source edits, and do
  not exist inside multiline strings (those lines are data).
- Multiline strings use `(` ... `)` (stripped/dedented) or `((` ... `))`
  (verbatim).
- Dotted keys (`a.b: 1`) build nested objects and reopen-merge; escaped or
  quoted segments (`"a.b": 1`, `a\.b: 1`) keep a literal dot in one key.
- Integers in the safe range are JS numbers; larger in-range integers (up to
  the signed 64-bit bounds) are `bigint`; integer literals outside that domain
  parse as strings. `serializeKtav` emits bigint as a bare integer.
- Duplicate keys (`DuplicateKey`) and dotted/key-path conflicts
  (`KeyPathConflict`) are parser refusals, not ignored values.
- `parseKtav` followed by `serializeKtav` is **not** a formatting-preserving
  editor: it drops comments and normalizes formatting. For edits use
  `setKtavValue`/`updateKtavFile` or `formatKtav`; when the library cannot
  splice safely (`EditUnsupported`, for example a structural replacement that
  would erase interior comments or a noncontiguous dotted container, or
  `EditNotFound`), the call refuses with a `KtavError` explanation and the
  source remains unchanged.
- File publication never follows a target symlink, never replaces another
  process's temporary file, preserves an existing file's permission mode (new
  files are private `0o600`), and cleans up only its own temporary file after a
  failed write or rename.

## Checks and outward distribution

On a format-7 tree the tracked portable profile `.agents/<address>/agent.ktav` and the private per-address sections of `.agents/_meta/local.ktav` use this shared Ktav layer: profiles are validated by strict Ktav parsing plus the profile schema (`lib/work/profiles/profile-ktav.js`), and local address sections go through the same tree parser and validators (`lib/work/profiles/local-settings.js`). Legacy `node.json` profiles stay readable.

- `dev/test/unit/core/coordination/ktav/` covers parse/serialize, strict mode,
  duplicate/conflict errors, schema types/ranges/unknown fields, formatting,
  comments, multiline strings, dotted keys, big integers, safe edits/refusals
  and file atomicity; the file-write unit tests cover collision retry, failed
  rename/write cleanup, mode preservation, symlink/non-regular refusal and no-op
  strict/schema validation.
- `dev/test/e2e/installer/ktav.test.js` installs through the installer, copies
  the skill tree and copies the skills as a frozen engine without `node_modules`,
  then loads the installed module with `WebAssembly` and `fetch` disabled and
  `process.dlopen` refusing, and reads/writes a sample.
- `dev/scripts/tests.js` excludes `skills/agent-new/assets/ktav/vendor/ktav-0.9.0/**/*.js`
  from the own-code coverage thresholds (vendored third-party code); the
  wrapper modules under `skills/agent-new/assets/ktav/*.js` remain measured and
  must keep 100% line and function coverage. `dev/scripts/structure.js` exempts
  only `skills/agent-new/assets/ktav/vendor/ktav-0.9.0/` from own-code line and
  directory-count limits while still reporting symlinks. `check:artifacts`
  guards provenance, licenses, shipped and restored-upstream hashes, vendored
  imports and the absence of `sourceMappingURL` references. Details in
  [tests.md](tests.md) and [CONTRIBUTING](../../../.github/CONTRIBUTING.md).
