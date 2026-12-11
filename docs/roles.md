# Roles

A role is a name plus an instruction for the agent that gets the split, and optionally an agent.

- `/split <role>` uses the role's agent; a role without an agent splits into the same agent as the source conversation (the agent Herdr detects in the source pane, e.g. `gentle-shell` → `gentle`; otherwise `pi`/`claude`).
- `/split <agent> <role>` uses that agent with the role's instruction.
- The split is named after the role unless `--name` is given.
- Built-in: `judge` → agent `gentle`, asks to run the `judgment-day` skill for an adversarial review of the pull request discussed in the conversation.
- Add or override roles in `~/.config/herdr-split/roles.json` (or under `$XDG_CONFIG_HOME`):

```json
{
  "critic": { "prompt": "Critique the plan discussed so far and list its weakest assumptions." },
  "judge": { "agent": "claude", "prompt": "Review the pull request discussed in this conversation." }
}
```

`agent`, `model` and `once` are optional; `prompt` is required. `"once": true` closes the split after its first turn (see [Once](once.md); anything but `true` or `false` is a configuration error naming the role). `model` is the model the role's agent starts with (`{ "agent": "claude", "model": "opus", "prompt": "..." }`); `/split <role> --model <id>` overrides it. A role named like an agent is a configuration error (exit 2) that names it. `send` and `unwatch` are reserved: they are `/split` subcommands (see [Watch](watch.md)), so an agent in `agents.json` or a role in `roles.json` with one of those names is a configuration error (exit 2) that says so, and a role file with that name is ignored with the same explanation.

## Role files

A longer role fits better in a Markdown file, one per role, named `<name>.md`:

- Personal: `~/.config/herdr-split/roles/<name>.md` (or under `$XDG_CONFIG_HOME`), next to `roles.json`.
- Project: `<git root>/.herdr-split/roles/<name>.md`, where the git root is the nearest directory with a `.git` above the directory `/split` runs in (the source conversation's). Outside a git repository there are no project roles.

```md
---
agent: claude
watch: every-turn
---
Critique the plan discussed so far.

- List its weakest assumptions, one finding per line, each one usable on its own.
```

- The whole body after the optional front-matter is the role's instruction (collapsed to one line in the notice, like a prompt, and in `herdr-split roles`). The front-matter takes `agent` and `watch` (`on-demand` or `every-turn`, see [Watch](watch.md)), and `model: <id>` (a model id, as in `roles.json`; `--model` wins over it); without `agent` the role splits into the source agent. `once: true` (see [Once](once.md)) closes the split after its first turn; `once: false` (or no `once` key) does not; it is inert in a project role. `herdr-split roles` shows a role's `watch`, `model` and `once` as optional trailing `key=value` tags after the source (`watch=<mode>`, then `model=<id>`, then `once=true`), and `help --json` lists all three.
- A *project* role's `watch:` never opens a link by itself, because project files come with the repository and a link lets another conversation read yours: without `--watch` there is no link and no watching line in the notice; with a bare `--watch` the project role's `watch:` picks the mode (on-demand when it sets none); `--watch=<mode>` still wins. Personal roles and `roles.json` keep opening a link from `watch:` without the flag.
- Order: a personal role file overrides `roles.json`, which overrides the built-ins.
- A project role only adds a new name: a project file named like a personal, `roles.json` or built-in role is ignored with a warning and your role wins, so a cloned repository cannot redefine `judge`.
- A role file that cannot be used (empty body, bad file name, a name like an agent, unknown agent, malformed front-matter) does not stop other splits: it is ignored with `herdr-split: ignoring <file>: <reason>` on stderr and listed by `herdr-split roles`. Asking for it (`/split <name>`) exits 2 with that reason before any pane is touched.
- The split notice names the file a role came from, and Pi's `/split` completions show it next to each role. In Pi, ignored role files are reported when `/split` runs and in the command description.
- Only regular files of at most 64 KiB are read. A project role file that is a symlink is ignored, and when `.herdr-split` or `.herdr-split/roles` is itself a symlink no project roles are read (listed by `herdr-split roles` as `*` with the reason, and asking for a role that is not found names that symlink), so a cloned repository cannot point a role at a device or a file outside it; a personal role file may be a symlink to a regular file. The type is checked before opening, so directories, devices and FIFOs are not opened; the file is then opened once, without waiting on a FIFO, rechecked and read up to the limit through that one descriptor, so a file swapped for one of them after the check may be opened but is never read. Ignored files are reported like any invalid role file.
- Control characters (C0/C1, except newline and tab in the body) are removed from role prompts and from every reason printed, and shown as `\xNN` in file names and paths (so a file named `jud<ESC>ge.md` is listed as `jud\x1bge`, never as `judge`), so a role file cannot put terminal escape sequences on your screen.
- An invalid personal role file hides the `roles.json` or built-in role of the same name, and no project role can take that name either: `/split <name>` exits 2 with the file's reason and `herdr-split roles` shows only the ignored lines. An invalid project file never changes an existing role.
