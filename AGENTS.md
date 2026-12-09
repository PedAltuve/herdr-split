# AGENTS.md

Instructions for coding agents working on this repository. Agents *using* `/split` read `herdr-split help --json`, [claude/split.md](claude/split.md) or [agy/split/SKILL.md](agy/split/SKILL.md).

## Layout

- `core/` — CLI (`cli.ts`), `/split` parser (`command.ts`), single-source help table (`help.ts`), sessions/transcripts (`sessions.ts`), Herdr orchestration (`split.ts`), roles (`roles.ts`), watch links and mailboxes (`watch.ts`), `--once` runner (`once.ts`), and `*.test.ts`.
- `pi/` — Pi / gentle-shell `/split` extension (`index.ts`, `split-command.ts`, `watch.ts`) and tests.
- `claude/` — Claude Code `/split` command (`split.md`) and security/hook tests.
- `agy/` — Antigravity CLI skill (`split/SKILL.md`) and skill/hook tests.
- `bin/` — `herdr-split` wrapper running `node core/cli.ts`.
- `install.sh` — installs/uninstalls binary, adapters and watch hooks (`install.test.ts`).
- `docs/` — detailed user reference linked from [README.md](README.md).
- `odd/` — local gitignored workspace for task specs and logs (`odd/tasks/<name>.md`); never commit it.

## Running and testing

- Runs directly on Node >= 23.6 with no build step.
- Run all tests with `npm test` (`node --test`), or a single file with `node --test <path>`.

## Keeping flags, help and adapters in sync

`core/help.ts` is the single source of truth for CLI options, usage, `help --json` and `/split` usage. When adding or changing a flag, update all of these in the same commit:

1. `core/help.ts` (options table, synopsis, `slashUsage`)
2. [README.md](README.md) and the matching page in `docs/` ([docs/reference.md](docs/reference.md), etc.)
3. [claude/split.md](claude/split.md) (`argument-hint`)
4. [agy/split/SKILL.md](agy/split/SKILL.md) (front-matter `description`)
5. Pi completions and command description in [pi/split-command.ts](pi/split-command.ts)

Drift and security tests (`core/help.test.ts`, `core/cli-options.test.ts`, `claude/security.test.ts`, `agy/skill.test.ts`) check these surfaces against each other; never weaken them.

## Security rules

- **No user text reaches a shell.** Claude Code and agy run one fixed `herdr-split split ... --args-from-transcript` command with no user text (`$ARGUMENTS` and inline shell execution are forbidden). Pi invokes the CLI via `execFile`. `split` passes prompts to `pick` through an owner-only `--prompt-file`, never in the typed command.
- **Fish shell quoting.** Commands typed into panes run in the user's interactive shell, including `fish` (which unescapes `\'` inside single quotes). Any value interpolated into a typed command (such as `--model` ids and `agents.json` model flags) must stay within its shell-safe character set.
- **Project roles are inert.** Role files under `<git root>/.herdr-split/roles/` come with the repository: their `watch:` and `once:` never activate without explicit flags, they cannot override built-in, `roles.json` or personal roles, and project role files or directories must not be symlinks.
- **Notes hygiene.** Notes (`herdr-split note`) must be a single line (<= 2000 chars) with no control characters, no `<` and no Unicode format characters (category `Cf`, except joiners U+200C/U+200D and emoji tag characters).

## Conventions

- Write all repository artifacts (code, comments, docs, commits, PRs) in English.
- Use Conventional Commits (`feat(scope): ...`, `fix(scope): ...`, `docs: ...`, `chore(scope): ...`).
- Keep task specs, task checklists and session logs in `odd/tasks/<name>.md` (gitignored; do not commit `odd/`).
