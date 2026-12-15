# Format 5 portability baseline fixture

The fixture includes a format marker at `.agents/_meta/config.json` with `format_version` 5. The `.agents/coordinator/` parent cell and `.agents/coordinator/worker/` child cell are project memory. The parent includes a charter, note, decision, one open task and one completed task; the child includes a charter and note. The cell files are tracked and present in a clean, local clone made from a temporary repository without contacting a remote. `conflict.txt` is a tracked base file used for an unrelated merge conflict.

## Observed baseline recorded by the test

- The fixture and its temporary source repository working tree contain `.agents/_meta/config.json` with `format_version` 5. The test's custom source `.gitignore` excludes `.agents/_meta/`, so that file is ignored by the source repository and is absent from a clean local clone.
- Tracked cell memory is present in the clone.
- In the clone, a local `.agents/_meta/config.json` written at runtime is ignored by Git and does not appear in a subsequent clean clone. A record already on disk remains byte-for-byte intact through an unrelated, genuine tracked-file merge conflict and its abort.
- Backend-native session state is represented by a synthetic file under a temporary backend home outside the project repository. It is neither tracked nor located under the project's `.codex/` directory; it remains untouched through the same conflict/abort.
- `conflict.txt` exists in the committed baseline, both branches edit it, and Git reports an ordinary `UU conflict.txt` conflict. Its assertion does not expect conflict handling to hide or resolve it.

This is an observed-current-behavior baseline, not a claim that service records or native sessions are portable. It does not specify or depend on a restore feature.

## Future recovery criteria

Any future recovery/import workflow can be evaluated separately: it must distinguish the format marker and portable cell memory from ignored local service metadata and backend-native sessions, never imply those local states arrived in a clone when they did not, preserve pre-existing unrelated local state, and leave Git's conflict visible for normal resolution. Recovery must not require the original machine's absolute paths. This test does not require such a workflow to exist.

Test: `dev/test/e2e/portability/portability-v5.test.js` (discovered by the existing `*.test.js` test discovery).
