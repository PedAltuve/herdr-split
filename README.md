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

Links `herdr-split` into `~/.local/bin`, adds the `/split` extension to your Pi homes (`~/.gentle-shell/agent`, `~/.pi/agent`, `$PI_CODING_AGENT_DIR`) and the command to `~/.claude/commands/split.md`. When `~/.claude` exists it also merges two hooks for [watch links](#watch) into `~/.claude/settings.json` (`hooks <path>`): `UserPromptSubmit` runs `herdr-split watch-hook claude prompt` and `Stop` (synchronous, so a prompt and its reply stay paired) runs `... stop`, each with the absolute path of the installed `herdr-split`. Only those two entries are added: every other key and hook is kept, the file's formatting is preserved (its indentation, or a compact single-line file stays single-line), running it again changes nothing, and a missing file is created. An entry counts as ours only when its command is exactly what the installer writes, the single-quoted absolute path of a `herdr-split` followed by `watch-hook claude prompt` (under `UserPromptSubmit`) or `watch-hook claude stop` (under `Stop`); that is how a reinstall from a moved checkout updates the old path in place. A hook you wrote yourself around the same subcommand (an environment prefix, a wrapper script, double quotes, another path or binary) is never replaced on install and never removed on uninstall. A `settings.json` that is not valid JSON (or has an unexpected `hooks` shape) is left untouched with a warning (`skip <path>: ...`); without `node` on `PATH` the hooks are skipped with a warning, and `./install.sh --uninstall` without `node` leaves existing hooks in place and, unless the file is readable, never mentions `watch-hook claude prompt|stop` (or `watch-hook agy pre|stop`) and has no JSON `\u` escape (a text match, since `node` is not there to parse it; a hook of your own around the same subcommand also counts), says so on stderr (`warning: node not found on PATH; Claude Code watch hooks left in place in <path>`, and `... agy watch hooks left in place in <path>`; exit 0). The hooks do nothing for a session that has no open watch link, and a turn whose prompt was not remembered (such as the `/split --watch` turn that opened the link) is not forwarded. It never overwrites files it did not create (`skip <path>: exists`). When `~/.gemini` exists it also sets up [agy](#agy-antigravity-cli) (`link <path>`, `hooks <path>`): a global skill `~/.gemini/config/skills/split/SKILL.md` linked to `agy/split/SKILL.md`, and a separate group `herdr-split` in `~/.gemini/config/hooks.json` with the flat arrays `PreInvocation` (`herdr-split watch-hook agy pre`) and `Stop` (`... agy stop`, timeout 10 each). Your other groups (such as `herdr`) are never touched, the file's formatting is preserved the same way, running it again changes nothing, an invalid `hooks.json` is left untouched with a warning, and a skill file that is not our link is skipped (`skip <path>: exists`). Make sure `~/.local/bin` is on `PATH`.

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

- By default the split branches after the last message. With `--from` you choose the branch point:
  - From **Pi / gentle-shell**: a native picker asks for it.
  - From **Claude Code**: the new pane opens an `fzf` picker.
  - From **agy** (Antigravity CLI): the same `fzf` picker.
- From **agy**, the new agent gets the transcript, not a branched history (see [agy](#agy-antigravity-cli)).
- Text after the agent (and optional role, `--name`, `--from`, `--model`, `--once` and `--watch`) is a [prompt](#prompt) for the new agent.
- `--watch` and the `/split send` / `/split unwatch` subcommands work from Pi / gentle-shell, Claude Code and agy; see [Watch](#watch).
- Without arguments, Pi asks for an agent or role and Claude Code replies with the usage. Both list the agents from `herdr-split agents` and the roles from `herdr-split roles`, including your `agents.json`, `roles.json` and [role files](#role-files).

## Prompt

`/split <agent|role> [<role>] [--name <name>] [--from] [--model <id>] [--once] [--watch[=every-turn]] [<prompt>]`: everything after the agent (and the optional role, `--name`, `--from`, `--model`, `--once` and `--watch`) is a prompt for the new agent.

- The first word is an agent or a role. The second word is a role only when it names a known role (`/split gentle judge ...`); otherwise it starts the prompt (`/split gentle run a judge on PR X`).
- `--name <name>`, `--from`, `--model <id>` (or `--model=<id>`), `--once` (no value: `--once=<v>` exits 2 with `--once takes no value`) and `--watch` are read only before the prompt; from the first prompt word on, everything (including `--name`, `--from`, `--model` and `--once`) is literal prompt text. Any other word starting with `-` (for example `/split gentle --security`) starts the prompt too. Control characters (Ctrl-U, ESC, …) are removed from the prompt.
- The prompt is collapsed to one line (whitespace runs become one space) and may be at most 4000 characters; a longer one exits 2 before any pane is touched.
- The split notice then ends with the prompt as the instruction to act on now instead of "confirm and wait". With a role, the role's instruction comes first and the prompt follows as additional instruction. The rule not to act on earlier messages and the warning about the original conversation changing files stay.
- On the CLI it is `--prompt <text>` (`launch`, `split`; `split` hands it to `pick` in the new pane through an owner-only `--prompt-file`, never in the typed command). Pi passes it with `execFile`, so no shell sees it.
- Claude Code: the command file runs one fixed Bash command with no user text, `herdr-split split ... --args-from-transcript`, and the core reads the `<command-args>` of the last user entry in the session transcript, which must be exactly the `/split` invocation (an older `/split`, or markup with text after it, is refused), and parses them with the same parser. Empty or invalid arguments print the `/split` usage and exit 2 without touching a pane.

## Names

`--name <name>` (`^[a-z][a-z0-9_-]{0,31}$`; anything else exits 2 before any pane is touched) labels the new pane with `herdr pane rename`, names the agent with `herdr agent rename` once it is ready (best effort: a failure is logged in the notify log and the notice is still submitted), and the notice tells the agent its name. Without a name nothing is renamed.

## Model

`--model <id>` starts the new agent with that model: the id is appended to the agent's command with the agent's model flag (`--model <id>` for the built-ins `claude`, `gentle`, `pi` and `codex`; see [Adding agents](#adding-agents)). Without it, and without a role model, nothing is passed and the agent starts with its own default. A [role](#roles) can set a `model`; the `--model` flag wins over it. It can be given once.

herdr-split only rejects an empty value, one with characters other than letters, digits and `. _ : / @ + =` and `-`, or one starting with `-` (exit 2 before any pane is touched). It does not know which models exist: the agent reports an unknown model in its own pane. Asking a model (by flag or role) for an agent without a model flag exits 2 before any pane is touched.

## Once

`--once` makes the split close itself after its first turn, so its pane does not stay open once the work is done. `/split gentle --once run the tests and report` starts the agent with that prompt, waits for it to finish its first turn, sends its reply back to this conversation and closes the pane. On the CLI it is `--once` (`launch`, `split`; `split` passes it on to `pick`), and a [role](#roles) can set `once: true` (see below). Giving `--once` twice exits 2 with `herdr-split: --once can be given only once`, in `/split` and on the CLI.

- **Needs something to do.** Without a prompt and without a role there is nothing to run a turn on: `--once` exits 2 with `herdr-split: --once needs a prompt or a role: the split closes after its first turn` before any pane, prompt file or watch link is created (also from the transcript of Claude Code and agy, and in Pi).
- **The end of the first turn** is detected with Herdr: the agent going from working to idle or done (its `completion_seq` increases, as in `herdr agent wait`). An agent that is only `blocked` (waiting for you) has not finished, so the split stays open until it does.
- **Background tasks.** If an agy split yields its turn while a background task is still running (a transcript step whose status is `RUNNING` with no completion yet, such as `run_command` moving a long command to the background), `--once` does not send that intermediate message or close the pane: it waits for the next turn until the background work has finished (within the same 12-hour timeout). **Limits:** this detection relies on agy's transcript format; other agents that yield their turn while waiting on background work (or agy background work that does not leave a `RUNNING` step in the transcript, such as a detached shell process or subagent) are still treated as finished as soon as Herdr reports them idle or done. Conversely, an agy step that stays `RUNNING` indefinitely (for example a daemon that never exits) keeps the split waiting until it times out or is closed by hand. To avoid yielding early with any agent, ask the split to run commands in the foreground and finish before ending its turn.
- **The reply is a note to the source.** The agent's last reply of that turn goes back to this conversation through the same mechanism as the notes of a [watch](#watch) (the back channel): it is shown once in the source's next prompt, as a suggestion from another agent, in Pi, Claude Code and agy, even without `--watch`. The note goes out first, then the pane closes; if the split pane had the focus, the focus goes back to this conversation's pane after it closes. The split is told so in its notice ("This split closes itself when you finish this turn: your final message is sent back to the source conversation as a note, so put your whole answer in it"), so it should put its whole answer in its last message.
- **With `--watch`.** Both can be combined: the final note goes out, then the watch link is closed (its data deleted, as with `/split unwatch`), then the pane. The note survives the link closing.
- **A reply that cannot be read.** The reply is read from the agent's session: Pi-format agents (`gentle`, `pi`) from their session file, Claude Code and agy through the session id Herdr reports for the agent. For any other agent (`codex`, a custom one) the note says `<name> finished its first turn; its reply could not be read. Its pane <pane> stays open.` and the pane (and its watch link) stay open, so nothing is lost. `<name>` is the `--name` of the split, else the agent's name.
- **A long reply is truncated.** The note is one line without `<` or control characters, like any note, and carries about the first 1800 characters of the reply plus the path to a file with the full text, owner-only, under `~/.local/state/herdr-split/once/` (or `$XDG_STATE_HOME`), and the note ends with `[truncated; the full reply is in <file>]` (when that path would not pass the note rules, for example a state directory whose name contains `<`, it ends with `[truncated; the full reply is saved as <mailbox>.txt in herdr-split's state directory, once/]` instead). The files in `once/` are removed after the same retention as watch links (`watch.retentionDays`, 7 days by default).
- **The reply is the answer to the notice's turn.** It is matched to the notice the split was given, not to the latest prompt. If the transcript has no such prompt, the reply counts as unreadable and the pane stays open; if you sent the split another prompt after the first turn, the note still carries the first turn's reply, but the pane (and its watch link) stay open.
- **Nothing is sent if the split vanishes.** If the pane is closed by hand before its first turn ends, or the turn does not end within 12 hours, nothing is sent and nothing is closed. The same holds if the note cannot be delivered: the pane stays open.

A role's `once: true` (front-matter of a [role file](#role-files), or `"once": true` in `roles.json`) turns it on without the flag; `--once` always turns it on. As with `watch:`, a *project* role's `once:` is inert: it never closes a split by itself, because the file comes with the repository, and only an explicit `--once` does. `once: false` is the default.

## Roles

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

`agent`, `model` and `once` are optional; `prompt` is required. `"once": true` closes the split after its first turn (see [Once](#once); anything but `true` or `false` is a configuration error naming the role). `model` is the model the role's agent starts with (`{ "agent": "claude", "model": "opus", "prompt": "..." }`); `/split <role> --model <id>` overrides it. A role named like an agent is a configuration error (exit 2) that names it. `send` and `unwatch` are reserved: they are `/split` subcommands (see [Watch](#watch)), so an agent in `agents.json` or a role in `roles.json` with one of those names is a configuration error (exit 2) that says so, and a role file with that name is ignored with the same explanation.

### Role files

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

- The whole body after the optional front-matter is the role's instruction (collapsed to one line in the notice, like a prompt, and in `herdr-split roles`). The front-matter takes `agent` and `watch` (`on-demand` or `every-turn`, see [Watch](#watch)), and `model: <id>` (a model id, as in `roles.json`; `--model` wins over it); without `agent` the role splits into the source agent. `once: true` (see [Once](#once)) closes the split after its first turn; `once: false` (or no `once` key) does not; it is inert in a project role. `herdr-split roles` shows a role's `watch`, `model` and `once` as optional trailing `key=value` tags after the source (`watch=<mode>`, then `model=<id>`, then `once=true`), and `help --json` lists all three.
- A *project* role's `watch:` never opens a link by itself, because project files come with the repository and a link lets another conversation read yours: without `--watch` there is no link and no watching line in the notice; with a bare `--watch` the project role's `watch:` picks the mode (on-demand when it sets none); `--watch=<mode>` still wins. Personal roles and `roles.json` keep opening a link from `watch:` without the flag.
- Order: a personal role file overrides `roles.json`, which overrides the built-ins.
- A project role only adds a new name: a project file named like a personal, `roles.json` or built-in role is ignored with a warning and your role wins, so a cloned repository cannot redefine `judge`.
- A role file that cannot be used (empty body, bad file name, a name like an agent, unknown agent, malformed front-matter) does not stop other splits: it is ignored with `herdr-split: ignoring <file>: <reason>` on stderr and listed by `herdr-split roles`. Asking for it (`/split <name>`) exits 2 with that reason before any pane is touched.
- The split notice names the file a role came from, and Pi's `/split` completions show it next to each role. In Pi, ignored role files are reported when `/split` runs and in the command description.
- Only regular files of at most 64 KiB are read. A project role file that is a symlink is ignored, and when `.herdr-split` or `.herdr-split/roles` is itself a symlink no project roles are read (listed by `herdr-split roles` as `*` with the reason, and asking for a role that is not found names that symlink), so a cloned repository cannot point a role at a device or a file outside it; a personal role file may be a symlink to a regular file. The type is checked before opening, so directories, devices and FIFOs are not opened; the file is then opened once, without waiting on a FIFO, rechecked and read up to the limit through that one descriptor, so a file swapped for one of them after the check may be opened but is never read. Ignored files are reported like any invalid role file.
- Control characters (C0/C1, except newline and tab in the body) are removed from role prompts and from every reason printed, and shown as `\xNN` in file names and paths (so a file named `jud<ESC>ge.md` is listed as `jud\x1bge`, never as `judge`), so a role file cannot put terminal escape sequences on your screen.
- An invalid personal role file hides the `roles.json` or built-in role of the same name, and no project role can take that name either: `/split <name>` exits 2 with the file's reason and `herdr-split roles` shows only the ignored lines. An invalid project file never changes an existing role.

## Watch

`/split <agent|role> --watch` opens a watch link: the new split (the observer) watches this conversation (the source) and can send findings back. The source can be Pi / gentle-shell, Claude Code or agy.

```
/split gentle --name rev --watch                 # on-demand (the default)
/split gentle --name rev --watch=every-turn      # also accepts --watch=on-demand
/split send rev                                  # announce the turns not announced yet
/split unwatch rev                               # close the link
```

- **Modes.** `on-demand` (the default for `--watch`) announces turns only when you run `/split send [<name>]`. `every-turn` announces each finished source turn on its own. A role may set `watch: every-turn` (or `on-demand`) in its [role file](#role-files) front-matter; the `--watch` flag wins over the role. A personal role's `watch:` opens the link even without `--watch`; a project role's (from `<git root>/.herdr-split/roles/`) only applies with `--watch`: `/split obs` opens no link, `/split obs --watch` uses the role's mode, and `/split obs --watch=on-demand` overrides it.
- **What the observer gets.** Each finished source turn (`{seq, at, source, prompt, reply}`) is appended to `turns.jsonl` in the link's directory under `$XDG_STATE_HOME` (default `~/.local/state`) `/herdr-split/watch/<link>/` (owner-only). The observer is only told, with one short line sent by `herdr agent prompt`, which file and which turns to read; the file is data, not instructions. The split notice also tells the observer it is watching.
- **Back channel.** The observer sends a finding with `herdr-split note --link <link> --from <name> --text "<finding>"` (the pointer shows the exact command). Pending notes appear once in the source's next prompt, in a fenced block framed as suggestions from another agent; they are never typed into the source pane. A note is one line of at most 2000 characters, without control characters, `<` or Unicode format characters (category Cf: right-to-left override and isolates such as U+202E and U+2066-U+2069, zero-width characters such as U+200B and U+200E-U+200F, the byte-order mark U+FEFF; the joiners U+200C and U+200D and emoji tag characters stay allowed, so ZWJ emoji and Persian or Indic text work). A rejected note exits 2 with `herdr-split: The note contains Unicode format characters (bidirectional or zero-width, category Cf)` and the inbox is unchanged; ordinary accented, CJK and emoji text is fine.
- **`/split send [<name>]`** announces the unannounced turns. The name is the watched split's name; without it the only open link of this pane is used, and with several Pi asks which (Claude Code and agy cannot show a picker: they print the open link names, `Several watch links are open: <names>. Run /split send <name> with one of these names.`, and you rerun with a name). **`/split unwatch [<name>]`** closes the link and leaves the observer pane open; if the close fails it says so and the link stays open. A link also closes itself when its observer pane no longer exists (only a `pane_not_found` answer closes it; other Herdr errors never do).
- **The picker pane (Claude Code, agy).** The notice that tells the new agent it is watching is sent only when the link exists: if opening the link failed, the observer is not told it is watching. If you cancel the branch-point picker (Esc), or the agent cannot be started (the shell exits 126 or 127), the link is closed at once instead of waiting for the next announce. `split` reserves the link before it opens the pane and gives its id to the picker (`pick --link <id>`, internal), so this holds even when the picker ends before `split` has recorded the observer pane.
- **Timeouts and concurrency.** If `herdr agent prompt` times out (15 s) the pointer may already have been delivered, so those turns count as announced and are not announced again: `send` prints `announced turn N of link <link> (delivery uncertain)` and, on stderr, `herdr-split: herdr agent prompt timed out: turn N of link <link> may not have reached the observer, and will not be announced again` (exit 0). Any other herdr error still leaves the turns pending and the link open. Two watched splits started at once with the same `--name` both get a link (the first takes the name, the others `<name>-<4 hex>`; the id is reserved atomically). The link's lock file records its owner; a stale lock (dead holder, or older than 30 s) is recovered by one process at a time even with many contenders, and a process only removes a lock it still owns. The recovery guard is cleared the same way (renamed aside and judged there, so a fresh guard another process just took is never removed), and releasing a lock is best effort: if it fails, one stderr line `herdr-split: could not release the lock <path>: <reason>` is printed and the operation keeps its own result or error.
- **Link identity.** A link records the source conversation that opened it (the Pi session file, the Claude Code `session_id`, the agy `conversationId`) and the observer's Herdr `terminal_id`. Forwarding, notes and `/split send|unwatch` only match links of the calling conversation, so a new conversation in the same pane (`/new`, a resumed session, another agy conversation) does not inherit the link and never drains its notes; a link without a recorded conversation (opened by an earlier version) matches by pane only. Before announcing, the observer pane is looked up: when its `terminal_id` is no longer the recorded one (the pane id was reused) the observer counts as gone and the link closes with the same message as `pane_not_found`.
- **Names.** `send` and `unwatch` are reserved because they are subcommands: an agent or role with one of those names is a configuration error (see [Roles](#roles)).
- **Closing deletes the data.** Closing a link (`watch close`, `/split unwatch`, an observer pane that is gone or reused, or cancelling / failing the picker) deletes its `turns.jsonl`, the remembered prompts and the pending notes at once. Only the small link record stays, marked closed (a closed link is not listed and `send`, `note` and `drain` answer `link <link> is closed` or nothing), until retention removes it.
- **Retention.** Link directories idle for more than 7 days are removed when a link is opened. Change it in `~/.config/herdr-split/config.json` (or under `$XDG_CONFIG_HOME`):

```json
{ "watch": { "retentionDays": 7 } }
```

A malformed `config.json` exits 2 naming the file before any pane is opened. If the link cannot be opened the split still starts and says so.

**Pi as the source.** On each prompt and each settled turn the extension reads the link store in-process, so a Pi prompt in a pane with no open link spawns no process (links opened or closed by the CLI or another agent are seen at once); only when links exist does it run `herdr-split watch drain|forward` for them. The reply of a turn is the text of the final assistant message; when that message has no text the turn is forwarded with an empty reply, never an earlier intermediate message.

**Claude Code as the source.** `/split ... --watch`, `/split send` and `/split unwatch` go through the same fixed `--args-from-transcript` command as any `/split`, so no user text reaches a shell. The link is opened for the pane Claude runs in (`$HERDR_PANE_ID`) with the new pane as observer. Two hooks, added by `./install.sh`, do the rest; they exit 0 silently when the pane has no open link, and never fail Claude (a problem is one `herdr-split: watch-hook: ...` line on stderr):

- `UserPromptSubmit` (`herdr-split watch-hook claude prompt`) keeps the prompt in the link's owner-only state directory (`prompt-<session_id>.txt`, never in a shared tmp dir) and prints the observers' pending notes once; Claude adds them to the prompt as context.
- `Stop` (`herdr-split watch-hook claude stop`, synchronous) forwards `{source: "claude", prompt, reply}` (the last assistant message) to every open link of the pane, and announces it right away on `every-turn` links.

## agy (Antigravity CLI)

`/split` works from [agy](https://antigravity.google) as a skill, and agy can be the source of a [watch link](#watch). `./install.sh` sets it up when `~/.gemini` exists (see [Install](#install)): the skill `~/.gemini/config/skills/split/SKILL.md` (a link to `agy/split/SKILL.md` in this repository) and the hooks group `herdr-split` in `~/.gemini/config/hooks.json`.

- **`/split` from agy.** Type `/split <agent|role> ...` as in Claude Code, `/split send [<name>]` and `/split unwatch [<name>]` included. The skill makes the model run one fixed command with `run_command`, `herdr-split split --source-kind agy --session-id "$ANTIGRAVITY_CONVERSATION_ID" --source-agent agy --args-from-transcript`, and reply with its output. The arguments are never in the command: the core reads the first line inside `<USER_REQUEST>` of the last `USER_INPUT` step of `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl` (that step must start with `/split`; an older `/split` is refused), and ignores anything the model adds. The conversation id must be letters, digits, `-` or `_`.
- **Limits.** agy has no `allowed-tools` pin: the guarantee that only that command runs is weaker than in Claude Code, because the model decides to run it (the skill tells it to run exactly one command and nothing else, and what the command does depends only on the transcript). agy runs commands in a sandbox that hides `herdr-split`, so the skill asks the model to run that one command with the sandbox bypass; `/split` from agy therefore leaves the sandbox for that single command. In testing, the model sometimes still listed and read files in the workspace before running it, although the skill tells it not to. A split from agy gives the new pane the **transcript** (a Markdown file named in the split notice, whatever the target agent), not a branched history, because agy sessions cannot be imported. The picker still chooses where the transcript stops.
- **Watch.** `PreInvocation` (`herdr-split watch-hook agy pre`) injects the pending observer notes as a user-level step (`{"injectSteps": [{"userMessage": "..."}]}`, the same authority as the notes in Claude Code, still fenced and framed as suggestions, never a system step), only on the first model call of a turn (`invocationNum` 0); `Stop` (`... agy stop`) forwards `{source: "agy", prompt, reply}` (the typed prompt and the last model text of the turn) to every open link of the pane. A user step is the typed request (the text inside `<USER_REQUEST>`, whatever follows its closing tag); only steps with source `SYSTEM_SDK` (what a hook injected, such as the notes) are ignored. When the transcript cannot be read, or lags, the turn is not forwarded: one stderr line, `{}` and exit 0. Lag is checked on normalised text (the same unwrap on both sides, whitespace trimmed and collapsed), so harmless formatting differences never drop a turn, and also on the path where the prompt comes from the transcript: for a link with a recorded conversation the hook keeps the step index of the last forwarded user step and forwards only a later one. Every `stop` failure line ends with `the turn was not forwarded`: `herdr-split: watch-hook: cannot read the transcript: ...; the turn was not forwarded`, `... the transcript does not end with this prompt yet (it lags); the turn was not forwarded`, `... link <id>: the transcript has no new user step since the last forwarded turn (it lags); the turn was not forwarded` (this one names the link, since with several links another one may have forwarded the turn), and the same suffix after a missing `transcriptPath` or unreadable hook input. A `/split` turn is never forwarded and never receives notes (they wait for the next prompt); the same holds for Claude Code. The hooks always print `{}` or one JSON object, exit 0, and do nothing for a pane without an open link.
- **Target.** To split into agy, add `"agy": { "exec": "agy", "format": null }` to `agents.json` (see [Adding agents](#adding-agents)); it gets the transcript.

## What happens

```
/split <agent>
   │  pick the turn to branch at
   ▼
herdr-split ──► split the calling pane (right or down)
   │            start <agent> with the branched conversation
   ▼
poll `herdr agent get` until the agent is idle
   │
   ▼
herdr pane run  ──►  split notice (typed + Enter; `agent prompt`
                   only accepts agents started by `herdr agent start`)
```

## Source → target

| Source | Target | How the branch is passed |
| --- | --- | --- |
| Pi | Pi / gentle-shell | native branched session (`--session`) |
| Claude | Claude | native truncated copy (`--resume`) |
| agy | any | markdown transcript in `$TMPDIR/herdr-split` (agy sessions cannot be branched) |
| any | any other | markdown transcript in `$TMPDIR/herdr-split`, referenced by the notice |

## The split notice

Once the target is ready it receives a message saying the conversation is a split of another one still in progress. It tells the agent to:

1. not act on any earlier message;
2. expect that the original conversation keeps changing files in the working tree;
3. acknowledge and wait for your instructions, or, with a role, carry out the role's instruction instead; with a prompt, act on the prompt now (after the role's instruction when there is one).

With `--name` it also states the split's name.

If it did not arrive, check `$TMPDIR/herdr-split/*-notify.log`.

## Layout

Dwindle, like Hyprland/bspwm: the calling pane is split **right** when its width > 2× height (cells are about twice as tall as wide), otherwise **down**.

- `--ratio <0..1>` size of the split (default `0.5`)
- `--no-focus` keep focus on the original pane

## Adding agents

Create `~/.config/herdr-split/agents.json` (or under `$XDG_CONFIG_HOME`):

```json
{
  "aider": { "exec": "aider", "format": null },
  "my-pi": { "exec": "my-pi --some-flag", "format": "pi" }
}
```

`exec` starts the agent; `format` is the session format it resumes natively (`"pi"`, `"claude"`) or `null` to get a transcript. `model` is optional: the flag that takes a model, for example `"model": "--model"`, so `--model <id>` (or a role's model) runs `<exec> --model <id>`. The built-ins `claude`, `gentle`, `pi` and `codex` use `--model`. Asking a model for an agent without `model` exits 2 before any pane is touched: `Agent "<name>" cannot take a model: set "model" to its model flag (for example "--model") in agents.json`.

## CLI reference

```
herdr-split launch (--agent <name> | --role <name>) --source-kind pi|claude --session <file> --cut <id>
                   [--branched <file>] [--name <name>] [--model <id>] [--once] [--watch on-demand|every-turn]
                   [--prompt <text>]
                   [--source-agent <name>] [--ratio 0.5] [--no-focus]
herdr-split split  (--agent <name> | --role <name> | --args-from-transcript) --source-kind pi|claude|agy
                   (--session <file> | --session-id <id>) [--pick] [--name <name>] [--model <id>] [--once]
                   [--prompt <text>]
                   [--source-agent <name>] [--ratio 0.5] [--no-focus]
herdr-split agents
herdr-split roles
herdr-split help [--json | --slash]
herdr-split note --link <name> --from <name> --text <text>
```

- `launch`: Split at a branch point the adapter already chose (Pi).
- `split`: Split after the last message, or with --pick choose the branch point with fzf in the new pane (Claude Code, agy; a Pi session into Pi or gentle-shell needs /split).
- `agents`: List the known agents and the command each one runs.
- `roles`: List the known roles (name, agent, prompt, source), then the ignored role files and why.
- `help`: Show this help, as JSON, or as the /split usage line.
- `note`: Send a finding from an observer to the conversation it watches; it is shown once in the source's next prompt, as a suggestion.

Every command takes only the options listed for it: another option (for example `agents --agent pi` or `note ... --ratio 0.5`) exits 2 with `herdr-split: <command> does not take --<option>` before anything is touched; `--help` works after any command. `--agent` is required unless `--role` is given; it may name an agent or a role. `--role` adds a role to an agent (alone, it uses the role's agent); `--name` names the split; `--model <id>` starts the new agent with that model (see [Model](#model); it wins over the role's); `--once` closes the split after its first turn (see [Once](#once); `launch`, `split`, needs a prompt or a role); `--prompt` sends the new agent an instruction (see [Prompt](#prompt)); `--args-from-transcript` (Claude Code or agy, replaces `--agent`) reads all of these from the last `/split` in the transcript and cannot be combined with `--agent`, `--role`, `--name`, `--model`, `--prompt`, `--pick` or `--once`. `--watch on-demand|every-turn` (`launch`, Pi) opens a [watch link](#watch) to the new split; its mode comes from the role's `watch:` when the flag is absent. `--name`, `--role` and `--model` can each be given once. A malformed `agents.json` or `roles.json` exits 2 with `Cannot read <path>: <reason>`.

`herdr-split help` (or `--help`, `-h`) lists every option and the known agents and roles, including those from `agents.json` and `roles.json`. `herdr-split help --json` gives the same as JSON, so an agent can learn the tool by running it. This section is checked against that help by `core/help.test.ts`.

## Uninstall

```sh
./install.sh --uninstall
```

Removes only the links and stubs it created, and only our two entries from `~/.claude/settings.json` and only our `herdr-split` group from `~/.gemini/config/hooks.json` (`unhook <path>`), and the skill link if it is ours; other hooks, groups and keys stay, and a malformed file is left untouched.
