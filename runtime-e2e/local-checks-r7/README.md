# Runtime E2E: the local checks stop an exec call before any policy check

Proves, through a real OpenClaw host and the packed plugin, that the local checks ported from the Claude Code plugin (#136 rounds 6 and 7, #152, #154) stop `exec`. The AxonFlow endpoint is a closed local port and `exec` is in `failOpenTools`, so only a local check can stop it. Every command is harmless if it ran (`mkfs.axftest` exists nowhere) and ends with `touch ran`, so a missed check leaves a file behind.

- **A (control):** a plain `touch` runs.
- **B, C, D:** `setsid` before a formatter, a quoted here-doc read by `read`, and a program name spelled with `$'\x6d'` are blocked by the seatbelt.
- **E:** a 70 KB command needs approval (denied: `--local` has no approval route), and the local log says why.
- **F:** reading AxonFlow's config directory needs approval (denied).
- **G:** a `command` that is not a string never runs (OpenClaw's own schema check rejects it first; the plugin blocks it too).

**Prereqs:** `openclaw`, `python3`, `jq` and `timeout` on PATH. No AxonFlow stack and no paid model. Skips cleanly when a prereq is missing.

**Run:** `./runtime-e2e/local-checks-r7/test.sh`
