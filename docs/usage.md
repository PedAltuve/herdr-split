# Usage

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

`--model <id>` starts the new agent with that model: the id is appended to the agent's command with the agent's model flag (`--model <id>` for the built-ins `claude`, `gentle`, `pi` and `codex`; see [Adding agents](reference.md#adding-agents)). Without it, and without a role model, nothing is passed and the agent starts with its own default. A [role](roles.md) can set a `model`; the `--model` flag wins over it. It can be given once.

herdr-split only rejects an empty value, one with characters other than letters, digits and `. _ : / @ + =` and `-`, or one starting with `-` (exit 2 before any pane is touched). It does not know which models exist: the agent reports an unknown model in its own pane. Asking a model (by flag or role) for an agent without a model flag exits 2 before any pane is touched.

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
