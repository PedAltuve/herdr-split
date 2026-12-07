/** Pure logic of Pi's /split: pick agent and turn, optionally branch natively, delegate to the core CLI. */
import { parseSplitCommand } from "../core/command.ts";
import { readSession } from "../core/sessions.ts";
import { slashUsage } from "../core/help.ts";
import { checkName, checkOnce, listRoles, loadRoles, resolveOnce, resolveTarget, resolveWatch, type Role } from "../core/roles.ts";
import { listAgents, modelArgs, type Agent } from "../core/split.ts";

/**
 * Agents and roles for hints only: an unreadable or malformed config falls back to the built-ins
 * so /split still registers; `problem` says why (running /split reports the error too).
 */
/** The reason a config failed to load, without the "Cannot read <file>: " prefix that `ignoring <file>` already says. */
function reason(error: unknown, file: string | undefined): string {
	const message = error instanceof Error ? error.message : String(error);
	const prefix = `Cannot read ${file}: `;
	return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

function hints(configFile: string | undefined, rolesFile: string | undefined, cwd?: string): { agents: Agent[]; roles: Role[]; problem?: string } {
	const problems: string[] = [];
	let agents: Agent[];
	try {
		agents = listAgents(configFile);
	} catch (error) {
		agents = listAgents();
		problems.push(`ignoring ${configFile}: ${reason(error, configFile)}`);
	}
	let roles: Role[];
	try {
		const loaded = loadRoles(rolesFile, agents, cwd);
		roles = loaded.roles;
		for (const s of loaded.skipped) problems.push(`ignoring ${s.source}: ${s.reason}`);
	} catch (error) {
		try {
			roles = listRoles(undefined, agents, cwd);
		} catch {
			roles = [];
		}
		problems.push(`ignoring ${rolesFile}: ${reason(error, rolesFile)}`);
	}
	return { agents, roles, problem: problems.length ? problems.join("; ") : undefined };
}

/**
 * What Pi registers for /split: description and completions both list the configured agents and roles.
 * Project roles come from the git root of `cwd` (default: the directory Pi runs in, read on each completion).
 */
export function splitCommandInfo(configFile: string | undefined, rolesFile?: string, cwd?: string) {
	const { agents, roles, problem } = hints(configFile, rolesFile, cwd);
	return {
		description: `Branch this conversation into another agent in a new Herdr pane: ${slashUsage(agents, roles)}${problem ? ` (${problem})` : ""}`,
		getArgumentCompletions: (prefix: string) => agentCompletions(prefix, configFile, rolesFile, cwd),
	};
}

/** `/split send` and `/split unwatch`: their completion descriptions. */
const SUBCOMMANDS: Record<string, string> = {
	send: "Announce the turns not announced yet to the observer",
	unwatch: "Close a watch link",
};

/** First word: agents and roles; second word (after an agent): roles. A role's description is where it comes from. */
export function agentCompletions(prefix: string, configFile?: string, rolesFile?: string, cwd?: string): { value: string; label: string; description?: string }[] | null {
	const { agents, roles } = hints(configFile, rolesFile, cwd);
	const words = prefix.split(/\s+/);
	const last = words.pop()!;
	const before = words.filter(Boolean);
	let names: string[];
	if (before.length === 0) names = [...agents.map((a) => a.name), ...roles.map((r) => r.name), ...Object.keys(SUBCOMMANDS)];
	else if (before.length === 1 && agents.some((a) => a.name === before[0])) names = roles.map((r) => r.name);
	else return null;
	const source = (n: string) => SUBCOMMANDS[n] ?? roles.find((r) => r.name === n && !agents.some((a) => a.name === n))?.source;
	const items = names.filter((n) => n.startsWith(last)).map((n) => ({ value: [...before, n].join(" "), label: n, description: source(n) }));
	return items.length ? items : null;
}

export interface SplitDeps {
	env: Record<string, string | undefined>;
	sessionFile: string;
	leafId: string | undefined;
	configFile: string | undefined;
	rolesFile?: string;
	/** Where /split runs; project roles come from its git root (default: process.cwd()). */
	cwd?: string;
	select(title: string, options: string[]): Promise<string | undefined>;
	notify(msg: string, level: "info" | "error"): void;
	branch(sessionFile: string, cutId: string): string;
	launch(args: string[]): Promise<{ pane: string; command: string; agent?: string; watch?: { link: string; mode: string }; watchError?: string }>;
	/** Runs `herdr-split <args>` (the `watch` commands behind send and unwatch). */
	cli(args: string[]): Promise<{ code: number; out: string; err: string }>;
}

interface OpenLink {
	link: string;
	name?: string;
	observer: string;
	mode: string;
	/** A mailbox only carries a once split's note back to this conversation: it is not a watch link. */
	mailbox?: true;
}

const withoutPrefix = (text: string) => text.trim().replace(/^herdr-split: /, "");

/** The link a `/split send|unwatch [<name>]` is about: the named one, the only one, or the one the user picks. */
async function chooseLink(deps: SplitDeps, name: string | undefined): Promise<OpenLink | undefined> {
	const listed = await deps.cli(["watch", "list", "--source-pane", deps.env.HERDR_PANE_ID!, "--source-session", deps.sessionFile]);
	if (listed.code !== 0) throw new Error(withoutPrefix(listed.err || listed.out));
	const links = (JSON.parse(listed.out) as OpenLink[]).filter((l) => !l.mailbox).filter((l) => name === undefined || l.name === name || l.link === name);
	if (links.length === 0) {
		deps.notify(name === undefined ? "No watch link is open for this conversation. Start one with /split <agent> --watch." : `No open watch link named "${name}" for this conversation.`, "error");
		return undefined;
	}
	if (links.length === 1) return links[0];
	const label = (l: OpenLink) => `${l.name ?? l.link} (pane ${l.observer}, ${l.mode})`;
	const picked = await deps.select("Which watch link?", links.map(label));
	const chosen = links.find((l) => label(l) === picked);
	if (!chosen) deps.notify("Cancelled.", "info");
	return chosen;
}

/** `/split send [<name>]` announces the pending turns; `/split unwatch [<name>]` closes the link (the observer pane stays). */
async function runWatchCommand(command: "send" | "unwatch", words: string[], deps: SplitDeps): Promise<void> {
	if (words.length > 1) {
		deps.notify(`/split ${command} takes at most one name`, "error");
		return;
	}
	const chosen = await chooseLink(deps, words[0]);
	if (!chosen) return;
	if (command === "send") {
		const r = await deps.cli(["watch", "send", "--link", chosen.link]);
		deps.notify(withoutPrefix(r.code === 0 ? r.out : r.err || r.out), r.code === 0 ? "info" : "error");
		return;
	}
	const r = await deps.cli(["watch", "close", "--link", chosen.link]);
	if (r.code !== 0) deps.notify(`Could not close watch link ${chosen.name ?? chosen.link}: ${withoutPrefix(r.err || r.out)}. The link stays open.`, "error");
	else deps.notify(`Watch link ${chosen.name ?? chosen.link} closed. The observer pane ${chosen.observer} stays open.`, "info");
}

export async function runSplit(args: string, deps: SplitDeps): Promise<void> {
	try {
		if (deps.env.HERDR_ENV !== "1" || !deps.env.HERDR_PANE_ID) {
			deps.notify("/split needs Herdr: run Pi inside a Herdr pane.", "error");
			return;
		}
		const words = args.trim().split(/\s+/).filter(Boolean);
		if (words[0] === "send" || words[0] === "unwatch") {
			await runWatchCommand(words[0], words.slice(1), deps);
			return;
		}
		let parsed;
		try {
			const agents = listAgents(deps.configFile);
			const { roles, skipped } = loadRoles(deps.rolesFile, agents, deps.cwd);
			for (const s of skipped) deps.notify(`ignoring ${s.source}: ${s.reason}`, "info");
			parsed = parseSplitCommand(args, agents, roles);
		} catch (error) {
			deps.notify(error instanceof Error ? error.message : String(error), "error");
			return;
		}
		let first = parsed.agent;
		if (!first) {
			const agents = listAgents(deps.configFile);
			const picked = await deps.select("Split into which agent or role?", [...agents.map((a) => a.name), ...listRoles(deps.rolesFile, agents, deps.cwd).map((r) => r.name)]);
			if (!picked) {
				deps.notify("Split cancelled.", "info");
				return;
			}
			first = picked;
		}
		let resolved;
		try {
			checkName(parsed.name);
			resolved = resolveTarget({ agent: first, role: parsed.role }, deps.configFile, deps.rolesFile, deps.cwd);
			// An agent without a model flag fails here, before the turn is picked or a session is branched.
			if (resolved.agent) modelArgs(resolved.agent, parsed.model ?? resolved.role?.model);
			// --once with nothing to do fails here too, before the turn is picked or a session is branched.
			checkOnce(resolveOnce(parsed.once === true, resolved.role), parsed.prompt, resolved.role);
		} catch (error) {
			deps.notify(error instanceof Error ? error.message : String(error), "error");
			return;
		}
		// A role without an agent splits into the source agent, which in Pi is a Pi-format agent;
		// a resolved agent branches natively only when it resumes Pi sessions (format null gets a transcript).
		const piFormat = resolved.agent ? resolved.agent.format === "pi" : true;

		const turns = readSession("pi", deps.sessionFile, deps.leafId).turns;
		if (!turns.length) {
			deps.notify("This conversation has no messages to branch from yet.", "info");
			return;
		}
		let turn = turns[turns.length - 1]!;
		if (parsed.from) {
			const labels = turns.map((t) => `${t.index}. ${t.prompt}`).reverse();
			const choice = await deps.select("Branch after which message? The branch keeps it and everything before it.", labels);
			const chosen = choice === undefined ? undefined : turns[labels.length - 1 - labels.indexOf(choice)];
			if (!chosen) {
				deps.notify("Split cancelled.", "info");
				return;
			}
			turn = chosen;
		}

		const launchArgs = ["launch", "--agent", first, ...(parsed.role ? ["--role", parsed.role] : []), "--source-kind", "pi", "--session", deps.sessionFile, "--cut", turn.cutId];
		if (piFormat) launchArgs.push("--branched", deps.branch(deps.sessionFile, turn.cutId));
		if (parsed.name) launchArgs.push("--name", parsed.name);
		if (parsed.model) launchArgs.push("--model", parsed.model);
		if (parsed.once) launchArgs.push("--once");
		if (parsed.watch) launchArgs.push("--watch", resolveWatch(parsed.watch, parsed.bare === true, resolved.role)!);
		if (parsed.prompt) launchArgs.push("--prompt", parsed.prompt);
		const { pane, agent, watch, watchError } = await deps.launch(launchArgs);
		const opened = `Split opened in pane ${pane} with ${agent ?? resolved.agent?.name ?? parsed.role ?? first}`;
		if (watchError) {
			deps.notify(`${opened}, but the watch link could not be opened: ${watchError}`, "error");
			return;
		}
		// The split's name is what `/split send <name>` takes; an unnamed one is addressed by position.
		const named = parsed.name ?? resolved.role?.name;
		const who = named ? ` ${named}` : "";
		const watching = !watch
			? ""
			: watch.mode === "every-turn"
				? ` Watching (every-turn): each finished turn is announced; /split unwatch${who} stops it.`
				: ` Watching (on-demand): /split send${who} announces the new turns; /split unwatch${who} stops it.`;
		deps.notify(`${opened}.${watching}`, "info");
	} catch (error) {
		deps.notify(`/split failed: ${error instanceof Error ? error.message : String(error)}`, "error");
	}
}
