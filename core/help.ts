/**
 * The single source of herdr-split's documentation: `help`, `--help`, `help --json`, the
 * usage error and the adapters' `/split` usage come from this table. Drift tests keep the CLI
 * parser and the README in line with it.
 */
import type { Role } from "./roles.ts";
import type { Agent } from "./split.ts";

interface OptionDoc {
	value?: string;
	description: string;
	default?: string;
	short?: string;
}

const OPTION_DOCS: Record<string, OptionDoc> = {
	agent: { value: "<name>", description: "Agent to start in the new pane (see `herdr-split agents`), or a role (see `herdr-split roles`). Required unless --role is given." },
	role: { value: "<name>", description: "Role for the new split: its prompt tells the agent what to do. Without an agent, the role's agent (else the source agent) is used." },
	name: { value: "<name>", description: "Name of the split: labels the pane and the agent, and the notice tells the agent. Must match ^[a-z][a-z0-9_-]{0,31}$." },
	watch: { value: "on-demand|every-turn", description: "Make the new split observe this conversation (a watch link): turns are announced to it on `/split send` (on-demand) or after every finished turn (every-turn). Wins over a role's `watch:`." },
	model: { value: "<id>", description: "Model the new agent starts with, passed with the agent's model flag (`--model` for the built-in agents; `\"model\"` in agents.json). Wins over a role's `model`. The agent checks the name; herdr-split accepts only letters, digits and `. _ : / @ + = -`, not starting with `-`." },
	once: { description: "Close the new split after its first turn: its last reply goes back to this conversation as a note, then the pane closes. Needs a prompt or a role. A personal role's `once: true` turns it on without the flag; a project role's never does." },
	pick: { description: "Choose the branch point with fzf in the new pane (the CLI counterpart of `/split --from`); without it the split branches after the last message." },
	prompt: { value: "<text>", description: "Instruction for the new agent to act on now, sent with the split notice. One line (whitespace collapsed), at most 4000 characters." },
	"prompt-file": { value: "<file>", description: "Internal: read the prompt from this file and delete it (how split hands the prompt to pick without typing it into a shell)." },
	"args-from-transcript": { description: "Read the /split arguments (agent, role, --name, --from, --model, --once, prompt) from the last /split in the agy or Claude Code transcript instead of --agent/--role/--name/--model/--prompt; invalid or empty arguments print the /split usage and exit 2." },
	"source-kind": { value: "pi|claude|agy", description: "Session format of the conversation being split." },
	session: { value: "<file>", description: "Session file of the conversation being split." },
	"session-id": { value: "<id>", description: "Claude Code session id (file under ~/.claude/projects) or agy conversation id (file under ~/.gemini/antigravity-cli/brain)." },
	cut: { value: "<id>", description: "Entry id of the last turn the branch keeps." },
	branched: { value: "<file>", description: "Pi session already branched at --cut, resumed natively." },
	"source-agent": { value: "<name>", description: "Agent named in the split notice; Herdr detects it when omitted." },
	ratio: { value: "<0..1>", description: "Size of the new pane as a fraction of the calling pane.", default: "0.5" },
	"no-focus": { description: "Keep focus on the original pane." },
	json: { description: "Print the help as JSON for agents and scripts." },
	slash: { description: "Print only the /split usage line with the known agents." },
	help: { short: "-h", description: "Show this help (also after any command)." },
	link: { value: "<name>", description: "Watch link; must match ^[a-z0-9][a-z0-9_-]{0,63}$." },
	observer: { value: "<pane>", description: "Pane of the observer that watches the source conversation." },
	mode: { value: "on-demand|every-turn", description: "When turns are announced to the observer. Default on-demand." },
	from: { value: "<name>", description: "Who sends the note. Must match ^[a-z][a-z0-9_-]{0,31}$." },
	text: { value: "<text>", description: "The note: one line, at most 2000 characters, no control characters and no `<`." },
	"source-pane": { value: "<pane>", description: "Pane the conversation is split from." },
	"source-session": { value: "<id>", description: "Identity of the source conversation (Pi session file, Claude Code session id, agy conversation id); only links opened by it are matched." },
	"observer-terminal": { value: "<id>", description: "Herdr terminal id of the observer pane when the link was opened; a pane whose terminal changed counts as gone." },
	pane: { value: "<pane>", description: "Pane that receives the notice." },
	"notice-file": { value: "<file>", description: "File holding the split notice." },
	timeout: { value: "<ms>", description: "How long to wait for the agent to be ready.", default: "30000" },
};

export interface CommandDoc {
	name: string;
	synopsis: string[];
	summary: string;
	options: { name: string; required?: boolean }[];
	/** Runs inside the new pane; not part of the documented interface. */
	internal?: boolean;
	/** Options the command reads that are not part of its documented interface (every other option is rejected with exit 2). */
	hidden?: string[];
}

/** The options a command accepts: its documented ones, its hidden ones and --help; undefined for an unknown command. */
export function acceptedOptions(command: string | undefined): Set<string> | undefined {
	const doc = COMMANDS.find((c) => c.name === command);
	return doc && new Set([...doc.options.map((o) => o.name), ...(doc.hidden ?? []), "help"]);
}

const SPLIT_OPTIONS = [{ name: "role" }, { name: "name" }, { name: "model" }, { name: "once" }, { name: "prompt" }, { name: "source-agent" }, { name: "ratio" }, { name: "no-focus" }];

export const COMMANDS: CommandDoc[] = [
	{
		name: "launch",
		synopsis: [
			"herdr-split launch (--agent <name> | --role <name>) --source-kind pi|claude --session <file> --cut <id>",
			"                   [--branched <file>] [--name <name>] [--model <id>] [--once] [--watch on-demand|every-turn]",
			"                   [--prompt <text>]",
			"                   [--source-agent <name>] [--ratio 0.5] [--no-focus]",
		],
		summary: "Split at a branch point the adapter already chose (Pi).",
		options: [
			{ name: "agent" },
			{ name: "source-kind", required: true },
			{ name: "session", required: true },
			{ name: "cut", required: true },
			{ name: "branched" },
			{ name: "watch" },
			...SPLIT_OPTIONS,
		],
		hidden: ["source-pane"],
	},
	{
		name: "split",
		synopsis: [
			"herdr-split split  (--agent <name> | --role <name> | --args-from-transcript) --source-kind pi|claude|agy",
			"                   (--session <file> | --session-id <id>) [--pick] [--name <name>] [--model <id>] [--once]",
			"                   [--watch on-demand|every-turn] [--prompt <text>]",
			"                   [--source-agent <name>] [--ratio 0.5] [--no-focus]",
		],
		summary: "Split after the last message, or with --pick choose the branch point with fzf in the new pane (Claude Code, agy; a Pi session into Pi or gentle-shell needs /split).",
		options: [{ name: "agent" }, { name: "source-kind", required: true }, { name: "session" }, { name: "session-id" }, { name: "args-from-transcript" }, { name: "pick" }, { name: "watch" }, ...SPLIT_OPTIONS],
		hidden: ["source-pane"],
	},
	{ name: "agents", synopsis: ["herdr-split agents"], summary: "List the known agents and the command each one runs.", options: [] },
	{ name: "roles", synopsis: ["herdr-split roles"], summary: "List the known roles (name, agent, prompt, source), then the ignored role files and why.", options: [] },
	{
		name: "help",
		synopsis: ["herdr-split help [--json | --slash]"],
		summary: "Show this help, as JSON, or as the /split usage line.",
		options: [{ name: "json" }, { name: "slash" }, { name: "help" }],
	},
	{
		name: "note",
		synopsis: ["herdr-split note --link <name> --from <name> --text <text>"],
		summary: "Send a finding from an observer to the conversation it watches; it is shown once in the source's next prompt, as a suggestion.",
		options: [{ name: "link", required: true }, { name: "from", required: true }, { name: "text", required: true }],
	},
	{ name: "pick", synopsis: [], summary: "Start the agent at the last message, or with --pick choose the branch point with fzf first.", options: [{ name: "agent" }, { name: "source-kind" }, { name: "session" }, { name: "source-pane" }, { name: "source-agent" }, { name: "pick" }, { name: "role" }, { name: "name" }, { name: "model" }, { name: "once" }, { name: "prompt" }, { name: "prompt-file" }, { name: "watch" }, { name: "link" }], internal: true },
	{
		name: "watch",
		synopsis: [],
		summary: "Watch links (open|forward|send|drain|close|list); used by /split --watch and the source adapters.",
		options: [{ name: "link" }, { name: "observer" }, { name: "mode" }, { name: "source-pane" }, { name: "source-session" }, { name: "observer-terminal" }],
		internal: true,
	},
	{
		name: "watch-hook",
		synopsis: [],
		summary: "Claude Code and agy hook entrypoints (claude prompt|stop, agy pre|stop), read the hook JSON on stdin; installed into ~/.claude/settings.json and ~/.gemini/config/hooks.json by install.sh.",
		options: [],
		internal: true,
	},
	{ name: "notify", synopsis: [], summary: "Submit the split notice once the agent is ready; with --once, then wait for its first turn, send its reply to the source as a note and close the watch link and the pane.", options: [{ name: "pane" }, { name: "notice-file" }, { name: "timeout" }, { name: "name" }, { name: "once" }, { name: "agent" }, { name: "source-pane" }, { name: "source-session" }, { name: "link" }, { name: "session" }], internal: true },
];

const PUBLIC = COMMANDS.filter((c) => !c.internal);

export function optionDoc(name: string): OptionDoc {
	const doc = OPTION_DOCS[name];
	if (!doc) throw new Error(`undocumented option --${name}`);
	return doc;
}

/** The synopsis lines of the public commands, as in the README CLI reference. */
export function synopsis(): string[] {
	return PUBLIC.flatMap((c) => c.synopsis);
}

/** One-line usage, used by the usage error. */
export function usageLine(): string {
	return `Usage: herdr-split <${PUBLIC.map((c) => c.name).join("|")}> [options]`;
}

/** How to call /split from an agent, with the agents that can be split into. `watch: false` leaves out the watch options, for adapters without watch support. */
export function slashUsage(agents: Agent[], roles: Role[], watch = true): string {
	const agentList = agents.map((a) => a.name).join("|");
	const roleList = roles.map((r) => r.name).join("|");
	return `/split <${[agentList, roleList].filter(Boolean).join("|")}> [<role>] [--name <name>] [--from] [--model <id>] [--once]${watch ? " [--watch[=every-turn]]" : ""} [<prompt>]${watch ? " | /split send [<name>] | /split unwatch [<name>]" : ""} (agents: ${agentList}; roles: ${roleList})`;
}

function flag(name: string): string {
	const doc = OPTION_DOCS[name]!;
	return `${doc.short ? `${doc.short}, ` : ""}--${name}${doc.value ? ` ${doc.value}` : ""}`;
}

export function helpText(agents: Agent[], roles: Role[]): string {
	const width = Math.max(...PUBLIC.map((c) => c.name.length)) + 2;
	const used = new Set(PUBLIC.flatMap((c) => c.options.map((o) => o.name)));
	const names = Object.keys(OPTION_DOCS).filter((n) => used.has(n));
	const flagWidth = Math.max(...names.map((n) => flag(n).length)) + 2;
	return [
		"herdr-split: branch an agent conversation into a new Herdr pane.",
		"",
		"Usage:",
		...synopsis().map((l) => `  ${l}`),
		"",
		"Commands:",
		...PUBLIC.map((c) => `  ${c.name.padEnd(width)}${c.summary}`),
		"",
		"Options:",
		...names.map((n) => {
			const doc = OPTION_DOCS[n]!;
			return `  ${flag(n).padEnd(flagWidth)}${doc.description}${doc.default ? ` Default: ${doc.default}.` : ""}`;
		}),
		"",
		`Agents: ${agents.map((a) => a.name).join(", ")}`,
		`Roles: ${roles.map((r) => r.name).join(", ")}`,
		`From an agent: ${slashUsage(agents, roles)}`,
		"",
	].join("\n");
}

export function helpJson(agents: Agent[], roles: Role[]) {
	return {
		name: "herdr-split",
		description: "Branch an agent conversation at a chosen message into a new Herdr pane running another agent.",
		slashCommand: slashUsage(agents, roles),
		commands: PUBLIC.map((c) => ({
			name: c.name,
			synopsis: c.synopsis.map((l) => l.trim()).join(" ").replace(/\s+/g, " "),
			summary: c.summary,
			options: c.options.map((o) => {
				const doc = OPTION_DOCS[o.name]!;
				return { flag: `--${o.name}`, value: doc.value, description: doc.description, default: doc.default, required: o.required ?? false };
			}),
		})),
		agents: agents.map((a) => ({ name: a.name, exec: a.exec, format: a.format, model: a.model ?? null })),
		roles: roles.map((r) => ({ name: r.name, agent: r.agent, watch: r.watch, model: r.model, once: r.once, prompt: r.prompt, source: r.source })),
	};
}
