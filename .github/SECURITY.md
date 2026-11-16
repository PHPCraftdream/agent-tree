# Security Policy

Report suspected vulnerabilities privately with **Report a vulnerability** on this
repository's Security tab (GitHub private vulnerability reporting), not in a
public issue. Only the latest `main` is supported: the project is pre-1.0 and is
not published to npm.

The engine can start backend processes, create Git repositories and files under
an agent tree, and maintain journals and locks. A Git-backed cell is not an OS
sandbox; the backend runs with the invoking user's process permissions. Calls to
a real backend can modify files and incur charges. The default Claude backend
requires the real Claude Code CLI on `PATH`. Commit `a2c6666` records restoration
of the protected Claude backend recovered from session transcripts; this does not
constitute blanket security certification.

Process supervision is not an absolute containment guarantee. On Windows, kill
confirmation independently checks whether the spawned root PID has exited; it
does not enumerate and confirm the death of every descendant. If supervision is
lost or a kill is unconfirmed, the engine preserves a suspected-orphan lock so
later calls do not proceed as though the operation ended cleanly. That state
warns of uncertainty; it cannot prove that every child process has stopped.

Installer ownership uses a sentinel in `SKILL.md`, not a cryptographic
signature. `doctor` checks the marker and whether expected files exist; it does
not verify their contents against hashes or exercise the installed engine or
backend. Foreign manifests are skipped rather than overwritten, and user-added
files alongside owned skill files are preserved.

Unit tests inject process and filesystem outcomes; installer and engine E2E
tests use temporary projects and stub backends. Those tests do not certify every
real backend, environment, or installed CLI configuration. Commit `a2c6666`
reports selected real-Claude checks: session continuity, cost, and forced-kill
handling. These are history-reported checks, not a blanket certification; the
entire backend due-diligence checklist has not been empirically verified. See
[contributing](CONTRIBUTING.md) for the verification record and the
[backend due-diligence checklist](../skills/agent-new/assets/backends/README.md).
