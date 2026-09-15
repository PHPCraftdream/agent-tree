# Security Policy

This is a private, newly reconstructed source repository. It is not published
or installed by a package CLI. Report suspected issues privately to the
maintainer rather than opening a public issue.

The engine can spawn backend processes, create Git repositories under an
agent tree, and write journals and lock files. The current smoke tests check
source integrity only; they do not establish runtime safety. The backend CLI's
own behavior is outside this engine's control.
