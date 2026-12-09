# Reference

## CLI reference

```
herdr-split launch (--agent <name> | --role <name>) --source-kind pi|claude --session <file> --cut <id>
                   [--branched <file>] [--name <name>] [--model <id>] [--once] [--watch on-demand|every-turn]
                   [--prompt <text>]
                   [--source-agent <name>] [--ratio 0.5] [--no-focus]
herdr-split split  (--agent <name> | --role <name> | --args-from-transcript) --source-kind pi|claude|agy
                   (--session <file> | --session-id <id>) [--pick] [--name <name>] [--model <id>] [--once]
                   [--watch on-demand|every-turn] [--prompt <text>]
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

Every command takes only the options listed for it: another option (for example `agents --agent pi` or `note ... --ratio 0.5`) exits 2 with `herdr-split: <command> does not take --<option>` before anything is touched; `--help` works after any command. `--agent` is required unless `--role` is given; it may name an agent or a role. `--role` adds a role to an agent (alone, it uses the role's agent); `--name` names the split; `--model <id>` starts the new agent with that model (see [Model](usage.md#model); it wins over the role's); `--once` closes the split after its first turn (see [Once](once.md); `launch`, `split`, needs a prompt or a role); `--prompt` sends the new agent an instruction (see [Prompt](usage.md#prompt)); `--args-from-transcript` (Claude Code or agy, replaces `--agent`) reads all of these from the last `/split` in the transcript and cannot be combined with `--agent`, `--role`, `--name`, `--model`, `--prompt`, `--pick` or `--once`. `--watch on-demand|every-turn` (`launch`, `split`) opens a [watch link](watch.md) to the new split; its mode comes from the role's `watch:` when the flag is absent. `--name`, `--role` and `--model` can each be given once. A malformed `agents.json` or `roles.json` exits 2 with `Cannot read <path>: <reason>`.

`herdr-split help` (or `--help`, `-h`) lists every option and the known agents and roles, including those from `agents.json` and `roles.json`. `herdr-split help --json` gives the same as JSON, so an agent can learn the tool by running it. This section is checked against that help by `core/help.test.ts`.

## Adding agents

Create `~/.config/herdr-split/agents.json` (or under `$XDG_CONFIG_HOME`):

```json
{
  "aider": { "exec": "aider", "format": null },
  "my-pi": { "exec": "my-pi --some-flag", "format": "pi" }
}
```

`exec` starts the agent; `format` is the session format it resumes natively (`"pi"`, `"claude"`) or `null` to get a transcript. `model` is optional: the flag that takes a model, for example `"model": "--model"`, so `--model <id>` (or a role's model) runs `<exec> --model <id>`. The built-ins `claude`, `gentle`, `pi` and `codex` use `--model`. Asking a model for an agent without `model` exits 2 before any pane is touched: `Agent "<name>" cannot take a model: set "model" to its model flag (for example "--model") in agents.json`.
