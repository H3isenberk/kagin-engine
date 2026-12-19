# KIE Engineering Constitution

These rules bind all KIE work, human or agent. Change them only with the maintainers' approval.
(This is KIE's own constitution. Each game project gets its own, machine-checked one in
`.kie/constitution.json`; see `docs/SDK.md`.)

1. **Local-first.** No feature may require a proprietary cloud service. Telemetry is off by default
   (KIE sets `DO_NOT_TRACK=1` and `T3CODE_TELEMETRY_ENABLED=false` for the servers it starts).
2. **One application.** The user works in one KIE editor. Internal processes may stay separate, but
   the editor starts, supervises and stops them, and leaves no orphans.
3. **Upstreams stay upstream.** Godot and T3 Code live in `upstream/` as pinned submodules. Changes
   to them go through `patches/<name>/` only. KIE code lives outside `upstream/`.
4. **Do not rewrite reliable subsystems** to make them look proprietary.
5. **Editor and runtime are separate.** Agent infrastructure (`kie` module) is editor-only
   (`can_build` returns `env.editor_build`) and never ships in exported games. `KieSim` is inert
   without `--kie-*` arguments.
6. **Structured tools over screenshots and raw shell.** Engine access goes through typed bridge tools.
7. **Destructive operations need approval and leave an audit record.**
8. **The user decides** major architecture, approvals, merges and destructive actions. The
   Coder/Reviewer workflow commits only to its own task branch, never to the user's branch.
9. **Never claim it works unless it was tested.** `docs/STATUS.md` says
   what was tested and on which platform, and what was not.
10. **Measure, don't guess.** Performance and token figures say whether they are measured or
    estimated, on which machine, and how.
11. **Respect licenses and trademarks.** Keep MIT notices for Godot and T3 Code. KIE uses its own
    names ("KIE", "Agent Studio"); it refers to Godot and T3 Code only factually and states it is
    unofficial and unaffiliated.
12. **Respect provider terms.** KIE drives the user's own signed-in agent CLIs through T3 Code. It
    never extracts, proxies, stores or shares provider credentials, and never works around
    subscription limits or usage policies.
13. **No secrets in logs or context.** Tokens are redacted from logs, log and discovery files are
    private to the user (0600), and bridge tokens never appear in agent context.
14. **Hands off people's games.** KIE's tests use its own sample projects. No change to a real game's
    repository without its author's authorization.
15. **Never touch a live T3 Code install.** KIE uses `~/.kie/t3` (`--base-dir` and `T3CODE_HOME`),
    never `~/.t3`.
16. **No destructive Git.** No force-push, history rewrite of the user's branches, or mass delete
    without the user's authorization. Agent work happens in separate worktrees.
17. **Untrusted until authorized.** Skills with executable tools install only with explicit
    `--trust`; packages are integrity-checked; crash data stays local unless the user consents.
