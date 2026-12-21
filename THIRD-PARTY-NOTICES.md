# Third-party notices

## Ktav pure runtime (`@ktav-lang/ktav@0.9.0`)

Agent Tree vendors the `@ktav-lang/ktav/pure` entry point of `@ktav-lang/ktav`
version `0.9.0` so installed skills and the frozen engine copy can parse and write
Ktav without a user project's `node_modules`, native binaries, WASM, FFI,
subprocesses or network access.

- npm tarball: `https://registry.npmjs.org/@ktav-lang%2Fktav/-/ktav-0.9.0.tgz`
- Tarball SHA-256: `489ac92e10c4cb96d09556fe87a0d826a972183582fd0cd9ba1f344144e8e8c6`
- Tarball `sha512` integrity: `sha512-AE0eDNmTyuOeVomDRy33+ujYuSrBjj4kmQdLJwH0HGcIrxIL5g3jVDMkhHqOL+vBPSv2WhxPCmrEI3hKHHtkiA==`
- Upstream repository: `https://github.com/ktav-lang/js`
- License: `MIT OR Apache-2.0`, at the recipient's option; the same dual license as Agent Tree.
- Vendored subset: the runtime import closure of `/pure` — `dist/ts/pure.js`, `dist/ts/pure/**/*.js` and `dist/ts/internal/api.js` — together with their upstream `dist/ts/**/*.js.map` source maps (referenced by each shipped `//# sourceMappingURL=` comment and needed by coverage tooling), copied byte-for-byte under `skills/agent-new/assets/ktav/vendor/ktav-0.9.0/`.
- Provenance and per-file SHA-256 hashes (over LF-normalized UTF-8 text) for the runtime files, source maps and licenses: `skills/agent-new/assets/ktav/vendor/ktav-0.9.0/PROVENANCE.json`.

The upstream license texts ship verbatim beside the vendored files:

- [MIT](skills/agent-new/assets/ktav/vendor/ktav-0.9.0/LICENSE-MIT)
- [Apache-2.0](skills/agent-new/assets/ktav/vendor/ktav-0.9.0/LICENSE-APACHE)

`dev/scripts/artifacts.js` (`npm run check:artifacts`) verifies the provenance
manifest, every file hash, both license files, that no unexpected file exists in
the vendored directory, that every import in the vendored JavaScript is relative
to the vendored subtree, and that every `//# sourceMappingURL=` comment resolves
to a listed, hash-checked vendored `.js.map` file.
