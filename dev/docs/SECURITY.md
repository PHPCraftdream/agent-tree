# Security Policy

This is a private, newly reconstructed source repository. It is not published
or installed by a package CLI. Report suspected issues privately to the
maintainer rather than opening a public issue.

The engine can spawn backend processes, create Git repositories under an
agent tree, and write journals and lock files. Unit tests inject process and
filesystem outcomes; E2E tests use a local stub backend. They do not certify
the behavior of a separately installed backend CLI.
