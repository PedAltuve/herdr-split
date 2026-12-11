# herdr-split

`/split <agent>` branches your current agent conversation at a message you choose and continues it in a new [Herdr](https://herdr.dev) pane, running the agent you ask for.

## Requirements

- Herdr (the `herdr` CLI, and run inside a Herdr pane)
- Node >= 23.6 (runs the TypeScript core directly)
- `fzf` (branch-point picker with `--from` when the source is Claude Code or agy)

## Install

```sh
./install.sh
```

Links `herdr-split` into `~/.local/bin` (make sure it is on `PATH`), sets up `/split` for Pi / gentle-shell, Claude Code and agy, and merges the Claude Code and agy watch hooks without touching existing files or hooks. See [Install details](docs/install.md).

## Usage

```
/split claude
/split gentle     # gentle-shell
/split pi
/split codex
/split judge                      # a role: adversarial review of the PR (gentle + judgment-day)
/split gentle judge               # an agent plus a role
/split gentle --name reviewer     # name the split
/split gentle --from              # choose the branch point (default: after the last message)
/split claude --model opus        # start the new agent with that model
/split gentle --once run the tests and report   # close itself after its first turn (see Once)
/split gentle --name rev --watch  # the split watches this conversation (see Watch)
/split gentle run a judge on PR X           # a prompt: the new agent acts on it now
/split gentle judge only review PR 4        # agent + role + prompt
```

- By default the split branches after the last message. With `--from` you choose the branch point (native picker in Pi / gentle-shell; `fzf` in the new pane for Claude Code and agy).
- Without arguments, Pi asks for an agent or role and Claude Code replies with the usage. Both list the agents from `herdr-split agents` and the roles from `herdr-split roles`, including your `agents.json`, `roles.json` and [role files](docs/roles.md#role-files).

## Features

**Prompt.** Anything after the agent, optional role and flags is a one-line prompt the new agent acts on immediately instead of waiting. See [Prompt](docs/usage.md#prompt).

**Names.** `--name <name>` labels the new Herdr pane, names the agent once ready and tells the split its name in the notice. See [Names](docs/usage.md#names).

**Model.** `--model <id>` starts the new agent with that model, overriding a role's `model`. Built-ins pass `--model`; custom agents declare their flag in `agents.json`. See [Model](docs/usage.md#model).

**Once.** `--once` (or a personal role's `once: true`) closes the split after its first turn and sends its final reply back to this conversation as a note, even without `--watch`. See [Once](docs/once.md).

**Roles.** A role pairs a name with an instruction (and optional agent, model, watch mode or `once`). Built-in `judge` runs an adversarial PR review; add your own in `roles.json`, personal role files (`~/.config/herdr-split/roles/*.md`) or project role files (`.herdr-split/roles/*.md`). See [Roles](docs/roles.md).

**Watch.** `--watch` (on-demand with `/split send`, or `--watch=every-turn`) lets the split observe finished turns and send findings back with `herdr-split note`; close the link with `/split unwatch`. Works from Pi / gentle-shell, Claude Code and agy. See [Watch](docs/watch.md).

**agy (Antigravity CLI).** Installed as a skill and hooks group when `~/.gemini` exists. Splits from agy pass a Markdown transcript rather than a branched history; watch hooks work as in Claude Code. See [agy](docs/agy.md).

## Uninstall

Run `./install.sh --uninstall` to remove only the links, stubs and hooks created by the installer (see [Uninstall details](docs/install.md#uninstall)).

## Docs

- [Install & uninstall](docs/install.md) — installer paths, Claude Code and agy hooks, behavior without `node`
- [Usage](docs/usage.md) — Prompt, Names, Model, What happens, Source → target, The split notice, Layout
- [Once](docs/once.md) — closing a split after its first turn, reply truncation and edge cases
- [Roles](docs/roles.md) — built-ins, `roles.json`, personal and project role files
- [Watch](docs/watch.md) — watch links, back-channel notes, timeouts, retention, Pi and Claude Code sources
- [agy](docs/agy.md) — Antigravity CLI skill, limits, hooks and target setup
- [CLI reference & agents](docs/reference.md) — CLI synopsis, options, exit codes and `agents.json`
