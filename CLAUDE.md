# CLAUDE.md

Read [AGENTS.md](AGENTS.md) first; it is the contract for every agent, Claude Code included.

Claude Code specifics:

- Follow AGENTS.md's first rule for this codebase: every feature, error and failure must be visible in the dashboard (and manageable there where it can be), never only in a terminal or log.
- When running opt-outs, pass `--actor claude-code` to every `pd` command.
- Prefer the `pd` CLI over reading the database or key file directly. Never open `secrets/`, `/run/secrets/` or `/run/broker-break/`.
- Before finishing a code change, run `bun run typecheck && bun run lint && bun test`.
