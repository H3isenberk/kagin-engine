# Security

## Reporting

Please report a vulnerability privately through **Security > Report a vulnerability** on this repository, not in a public issue.
Only the latest version is maintained.

## What to know before you use it

- KIE **runs your project**: `kie connect`, `kie sim` and the Causal Lab start Godot with the game's own code. Only use them on
  projects you trust.
- AI agents can change your project. By default, reading and changing scenes is allowed, and running or deleting asks you first
  (or is refused without a display). Use version control.
- The editor bridge listens on `127.0.0.1` only and needs a random token from a file only you can read.
- Scripts from agents inside Blender are off unless you allow them for a limited time.

## What was tested

Automated tests cover unauthenticated, malformed and oversized bridge requests; refusal of risky tools without a person; tokens in
logs; leftover processes; skill packages that try to leave their folder; and paths outside the project. The bridge protocol has not
been fuzzed, and no outside security review has been done.
