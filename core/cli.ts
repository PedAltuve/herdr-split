/**
 * herdr-split CLI. Its commands and options are documented in ./help.ts, which also renders
 * `herdr-split help` (and `--help`, `help --json`); keep OPTIONS in line with that table.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { normalizePrompt, parseSplitCommand } from "./command.ts";
import { acceptedOptions, helpJson, helpText, slashUsage, usageLine } from "./help.ts";
import { addNote, announce, bindObserver, closeLink, dropPending, drain, forward, isNotesBlock, linkIsOpen, listOpen, openLink, recallPrompt, rememberPrompt, retentionDays, stateRoot, type Mode } from "./watch.ts";
import { agyUserText, conversationId, findAgySession as findAgySessionFile, findClaudeSession as findClaudeSessionFile, isSplitInvocation, lastSplitArgs, readSession, type PathEntry, type SourceKind } from "./sessions.ts";
import { runOnce } from "./once.ts";
import { checkName, checkOnce, loadRoles, resolveOnce, resolveTarget, resolveWatch, sourceAgentFor, type Role } from "./roles.ts";
import {
	checkModel,
	listAgents,
	modelArgs,
	openSplitPane,
	prepareTarget,
	resolveAgent,
	shellQuote,
	splitNotice,
	UsageError,
	waitAndNotify,
	type Agent,
	type Herdr,
} from "./split.ts";

const CLI = fileURLToPath(import.meta.url);

export const herdr: Herdr = (args) =>
	new Promise((resolve) => {
		const bin = process.env.HERDR_SPLIT_HERDR || "herdr";
		const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c) => (stdout += c));
		child.stderr.on("data", (c) => (stderr += c));
		child.on("error", (e) => resolve({ code: 127, stdout, stderr: String(e) }));
		child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
	});

function configFile(file = "agents.json"): string {
	const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	return join(base, "herdr-split", file);
}

const warned = new Set<string>();

/** The usable roles; each role file that was skipped is reported once on stderr and the command goes on. */
function rolesWithWarnings(agents: Agent[]): Role[] {
	const { roles, skipped } = loadRoles(configFile("roles.json"), agents);
	for (const s of skipped) {
		const line = `herdr-split: ignoring ${s.source}: ${s.reason}`;
		if (!warned.has(line)) console.error(line);
		warned.add(line);
	}
	return roles;
}

/**
 * The agent, role, name and model a command was asked for; every config and name error surfaces here, before any pane operation.
 * The model is `--model`, else the role's; whether the agent can take one is checked once the agent is known.
 */
function target(values: Values): { agent?: Agent; role?: Role; name?: string; model?: string } {
	const name = checkName(values.name);
	const flagModel = checkModel(values.model);
	rolesWithWarnings(listAgents(configFile()));
	const { agent, role } = resolveTarget({ agent: values.agent, role: values.role }, configFile(), configFile("roles.json"));
	const model = flagModel ?? role?.model;
	if (agent) modelArgs(agent, model);
	return { agent, role, name: name ?? role?.name, model };
}

function outDir(): string {
	return join(process.env.TMPDIR || tmpdir(), "herdr-split");
}

function sourceKind(value: string | undefined): SourceKind {
	if (value === "pi" || value === "claude" || value === "agy") return value;
	throw new UsageError(`--source-kind must be pi, claude or agy, got "${value ?? ""}"`);
}

function sourcePane(value: string | undefined): string {
	const pane = value || process.env.HERDR_PANE_ID;
	if (!pane || process.env.HERDR_ENV !== "1") throw new UsageError("herdr-split must run inside a Herdr pane (HERDR_ENV=1)");
	return pane;
}

/** The usage-error form of the session finders: a missing session is a mistake in what the user asked for. */
const orUsageError = (find: (id: string) => string) => (id: string): string => {
	try {
		return find(id);
	} catch (e) {
		throw new UsageError((e as Error).message);
	}
};
export const findClaudeSession = orUsageError(findClaudeSessionFile);
export const findAgySession = orUsageError(findAgySessionFile);

export const OPTIONS = {
	agent: { type: "string" },
	role: { type: "string", multiple: true },
	name: { type: "string", multiple: true },
	model: { type: "string", multiple: true },
	prompt: { type: "string" },
	"prompt-file": { type: "string" },
	"args-from-transcript": { type: "boolean", default: false },
	pick: { type: "boolean", default: false },
	once: { type: "boolean", default: false },
	"source-kind": { type: "string" },
	session: { type: "string" },
	"session-id": { type: "string" },
	cut: { type: "string" },
	branched: { type: "string" },
	"source-agent": { type: "string" },
	"source-pane": { type: "string" },
	"source-session": { type: "string" },
	"observer-terminal": { type: "string" },
	ratio: { type: "string", default: "0.5" },
	"no-focus": { type: "boolean", default: false },
	pane: { type: "string" },
	"notice-file": { type: "string" },
	timeout: { type: "string", default: "30000" },
	link: { type: "string" },
	observer: { type: "string" },
	mode: { type: "string" },
	watch: { type: "string" },
	from: { type: "string" },
	text: { type: "string" },
	json: { type: "boolean", default: false },
	slash: { type: "boolean", default: false },
	help: { type: "boolean", short: "h", default: false },
} as const;

type Parsed = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];
type Values = Omit<Parsed, "name" | "role" | "model"> & { name?: string; role?: string; model?: string; /** `--watch` typed without a mode (from the /split text). */ bareWatch?: boolean };

/** --name, --role and --model take one value; repeating them is a usage error rather than "last wins". */
function single(values: Parsed): Values {
	for (const flag of ["name", "role", "model"] as const) if ((values[flag]?.length ?? 0) > 1) throw new UsageError(`--${flag} can be given only once`);
	return { ...values, name: values.name?.[0], role: values.role?.[0], model: values.model?.[0] };
}

function required(values: Values, name: keyof Values): string {
	const v = values[name];
	if (typeof v !== "string" || !v) throw new UsageError(`--${String(name)} is required`);
	return v;
}

function ratio(values: Values): number {
	const r = Number(values.ratio);
	if (!(r > 0 && r < 1)) throw new UsageError(`--ratio must be between 0 and 1, got "${values.ratio}"`);
	return r;
}

/** The agent Herdr sees in the source pane (e.g. "gentle-shell"), unless given explicitly. */
async function sourceAgent(values: Values, pane: string, kind: SourceKind): Promise<string> {
	if (values["source-agent"]) return values["source-agent"];
	const res = await herdr(["agent", "get", pane]);
	try {
		const name = JSON.parse(res.stdout)?.result?.agent?.agent;
		if (res.code === 0 && typeof name === "string" && name) return name;
	} catch {
		// fall back to the session kind
	}
	return kind;
}

/** What a `--once` split's notify needs to deliver its reply and close it (the `notify --once` options). */
interface OnceTarget {
	agent: string;
	sourcePane: string;
	sourceSession?: string;
	/** The watch link opened for this split. */
	link?: string;
	/** Pi session file the agent resumed. */
	session?: string;
}

/** Start `notify` detached so the caller returns at once; its output goes to a log file. */
function spawnNotify(pane: string, notice: string, name?: string, once?: OnceTarget): string {
	mkdirSync(outDir(), { recursive: true });
	const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
	const noticeFile = join(outDir(), `${stamp}-notice.txt`);
	const log = join(outDir(), `${stamp}-notify.log`);
	writeFileSync(noticeFile, notice);
	const fd = openSync(log, "a");
	spawn(process.execPath, [CLI, "notify", "--pane", pane, "--notice-file", noticeFile, ...(name ? ["--name", name] : []),
		...(once ? ["--once", "--agent", once.agent, "--source-pane", once.sourcePane, ...(once.sourceSession ? ["--source-session", once.sourceSession] : []), ...(once.link ? ["--link", once.link] : []), ...(once.session ? ["--session", once.session] : [])] : [])], {
		detached: true,
		stdio: ["ignore", fd, fd],
		env: process.env,
	}).unref();
	return log;
}

/** The mode a split watches in (see resolveWatch): the --watch flag wins over the role's `watch:`; a project role's `watch:` needs a --watch; undefined means no watch. */
function watchMode(values: Values, role: Role | undefined): Mode | undefined {
	const flag = values.watch;
	if (flag !== undefined && flag !== "on-demand" && flag !== "every-turn") throw new UsageError(`--watch must be on-demand or every-turn, got "${flag}"`);
	return resolveWatch(flag, values.bareWatch === true, role);
}

async function launch(values: Values): Promise<void> {
	const { agent: resolved, role, name, model } = target(values);
	const mode = watchMode(values, role);
	// A broken config.json is a config error: say so before a pane is opened.
	if (mode) retentionDays();
	const prompt = normalizePrompt(values.prompt);
	const once = resolveOnce(values.once === true, role);
	checkOnce(once, prompt, role);
	const kind = sourceKind(values["source-kind"]);
	const src = sourcePane(values["source-pane"]);
	const session = readSession(kind, required(values, "session"));
	const cutId = required(values, "cut");
	const cwd = session.cwd || process.cwd();
	let source = resolved ? undefined : await sourceAgent(values, src, kind);
	const agent = resolved ?? sourceAgentFor(source!, kind, configFile());
	const plan = prepareTarget({ agent, session, cutId, branched: values.branched, outDir: outDir(), model });
	let terminal: string | undefined;
	const pane = await openSplitPane(herdr, { sourcePane: src, cwd, command: plan.command, ratio: ratio(values), focus: !values["no-focus"], name, onTerminal: (t) => (terminal = t) });
	source ??= await sourceAgent(values, src, kind);
	let watch: { link: string; mode: Mode } | undefined;
	let watchError: string | undefined;
	if (mode) {
		try {
			const opened = openLink({ link: name, suffixIfTaken: true, name, observer: pane, source: src, mode, sourceSession: conversationId(kind, values.session!, values["session-id"]), observerTerminal: terminal });
			watch = { link: opened.link, mode: opened.mode };
		} catch (error) {
			// The pane is already open: the split goes on, without a link, and says so.
			watchError = (error as Error).message;
			console.error(`herdr-split: could not open the watch link: ${watchError}`);
		}
	}
	const notice = splitNotice({ sourcePane: src, sourceAgent: source, cwd, transcript: plan.transcript, name, role, prompt, watch: watch !== undefined, once });
	// A Pi-format agent resumes the branched Pi session: that file is where its reply is read from.
	const log = spawnNotify(pane, notice, name, once ? { agent: agent.name, sourcePane: src, sourceSession: conversationId(kind, values.session!, values["session-id"]), link: watch?.link, session: agent.format === "pi" && kind === "pi" ? values.branched : undefined } : undefined);
	console.log(JSON.stringify({ pane, agent: agent.name, command: plan.command, transcript: plan.transcript ?? null, log, ...(watch ? { watch } : {}), ...(once ? { once } : {}), ...(watchError ? { watchError } : {}) }));
}

interface WatchCommand {
	command: "send" | "unwatch";
	words: string[];
}

/** `/split send|unwatch [<name>]` from Claude Code or agy: the named link, or the only open one (neither can show a picker). */
async function transcriptWatchCommand({ command, words }: WatchCommand, values: Values, conversation: string | undefined): Promise<number> {
	if (words.length > 1) throw new UsageError(`/split ${command} takes at most one name`);
	// A mailbox only carries a once split's note back: it is not a watch link to send to or close.
	const links = listOpen(sourcePane(values["source-pane"]), conversation ?? "").filter((l) => !l.mailbox).filter((l) => words[0] === undefined || l.name === words[0] || l.link === words[0]);
	const label = (l: { link: string; name?: string }) => l.name ?? l.link;
	if (links.length === 0) throw new Error(words[0] === undefined ? "No watch link is open for this conversation. Start one with /split <agent> --watch." : `No open watch link named "${words[0]}" for this conversation.`);
	if (links.length > 1) throw new Error(`Several watch links are open: ${links.map(label).join(", ")}. Run /split ${command} <name> with one of these names.`);
	const chosen = links[0]!;
	if (command === "send") return await watch({ ...values, link: chosen.link }, "send");
	try {
		closeLink(chosen.link);
	} catch (e) {
		throw new Error(`Could not close watch link ${label(chosen)}: ${(e as Error).message}. The link stays open.`);
	}
	console.log(`Watch link ${label(chosen)} closed. The observer pane ${chosen.observer} stays open.`);
	return 0;
}

/** The agent, role, name and prompt typed after `/split`, read from the Claude Code or agy transcript; never from the command line. */
function argsFromTranscript(values: Values, kind: SourceKind, file: string): Values | WatchCommand {
	if (values.agent || values.role || values.name || values.model !== undefined || values.prompt !== undefined || values.pick || values.once) {
		throw new UsageError("--args-from-transcript cannot be combined with --agent, --role, --name, --model, --prompt, --pick or --once");
	}
	if (kind !== "claude" && kind !== "agy") throw new UsageError("--args-from-transcript needs --source-kind claude or agy");
	const args = lastSplitArgs(readSession(kind, file));
	const agents = listAgents(configFile());
	const roles = rolesWithWarnings(agents);
	const usage = `usage: ${slashUsage(agents, roles)}`;
	if (args === undefined) throw new UsageError(`The last user message in the ${kind === "agy" ? "agy" : "Claude Code"} transcript is not a /split invocation\nherdr-split: ${usage}`);
	if (!args.trim()) throw new UsageError(usage);
	// send and unwatch are subcommands, reserved as names, and are routed before any target resolution.
	const words = args.trim().split(/\s+/);
	if (words[0] === "send" || words[0] === "unwatch") return { command: words[0], words: words.slice(1) };
	try {
		const parsed = parseSplitCommand(args, agents, roles);
		if (!parsed.agent) throw new UsageError("An agent or role is required");
		const next = { ...values, agent: parsed.agent, role: parsed.role, name: parsed.name, model: parsed.model, prompt: parsed.prompt, watch: parsed.watch, pick: parsed.from === true, once: parsed.once === true, bareWatch: parsed.bare === true };
		target(next);
		return next;
	} catch (error) {
		if (error instanceof UsageError) throw new UsageError(`${error.message}\nherdr-split: ${usage}`);
		throw error;
	}
}

async function split(values: Values): Promise<number> {
	let chosen = values["args-from-transcript"] ? undefined : target(values);
	let prompt = values["args-from-transcript"] ? undefined : normalizePrompt(values.prompt);
	const kind = sourceKind(values["source-kind"]);
	const sessionId = values["session-id"];
	const file = values.session || (sessionId && kind === "claude" ? findClaudeSession(sessionId) : sessionId && kind === "agy" ? findAgySession(sessionId) : undefined);
	if (values["args-from-transcript"]) {
		if (!file) throw new UsageError("--session or --session-id is required");
		const typed = argsFromTranscript(values, kind, file);
		if ("command" in typed) return await transcriptWatchCommand(typed, values, conversationId(kind, file, sessionId));
		values = typed;
		chosen = target(values);
		prompt = normalizePrompt(values.prompt);
	}
	const { agent: resolved, role, name, model } = chosen!;
	const mode = watchMode(values, role);
	// A broken config.json is a config error: say so before a pane is opened.
	if (mode) retentionDays();
	const once = resolveOnce(values.once === true, role);
	checkOnce(once, prompt, role);
	const src = sourcePane(values["source-pane"]);
	if (!file) throw new UsageError("--session or --session-id is required");
	const session = readSession(kind, file);
	if (session.turns.length === 0) throw new UsageError("The conversation has no messages to branch from yet");
	const cwd = session.cwd || process.cwd();
	const source = await sourceAgent(values, src, kind);
	const agent = resolved ?? sourceAgentFor(source, kind, configFile());
	// A Pi-format agent resumes a branched Pi session, and only the Pi adapter (/split → launch --branched) can branch one:
	// pick would fail after the user chose a turn, so say it before the prompt file, the link or the pane exist.
	if (kind === "pi" && agent.format === "pi") throw new UsageError(`split cannot branch a Pi session into ${agent.name}, which resumes Pi sessions: use /split in Pi or gentle-shell`);
	// The source agent is known only now: an agent without a model flag fails here, before the pane, not in pick.
	modelArgs(agent, model);
	// The prompt never enters the typed command (an interactive shell such as fish parses it): it goes through an owner-only file.
	let promptFile: string | undefined;
	if (prompt) {
		mkdirSync(outDir(), { recursive: true, mode: 0o700 });
		promptFile = join(outDir(), `${Date.now()}-${process.pid}-prompt.txt`);
		writeFileSync(promptFile, prompt, { flag: "wx", mode: 0o600 });
	}
	// The link is reserved before the pane exists, and its id goes to pick on its command line: a pick that ends first
	// (cancelled, or the agent fails to start) still finds the link and closes it. The observer is bound once the pane is open.
	let reserved: { link: string; mode: Mode } | undefined;
	let watching = "";
	if (mode) {
		try {
			const opened = openLink({ link: name, suffixIfTaken: true, name, observer: "", pending: true, source: src, mode, sourceSession: conversationId(kind, file, sessionId) });
			reserved = { link: opened.link, mode: opened.mode };
		} catch (error) {
			console.error(`herdr-split: could not open the watch link: ${(error as Error).message}`);
			watching = ` The watch link could not be opened: ${(error as Error).message}`;
		}
	}
	const args = [
		process.execPath, CLI, "pick",
		"--agent", agent.name,
		...(role ? ["--role", role.name] : []),
		...(name ? ["--name", name] : []),
		// The effective model (flag, else role), already checked here: pick launches exactly what split validated.
		...(model !== undefined ? ["--model", model] : []),
		"--source-kind", kind,
		"--session", file,
		"--source-pane", src,
		"--source-agent", source,
		...(values.pick ? ["--pick"] : []),
		// The effective once (flag, else a personal role's), so pick does not re-derive it from a project role.
		...(once ? ["--once"] : []),
		...(promptFile ? ["--prompt-file", promptFile] : []),
		...(reserved ? ["--watch", reserved.mode, "--link", reserved.link] : []),
	];
	const command = args.map(shellQuote).join(" ");
	let terminal: string | undefined;
	let pane: string;
	try {
		pane = await openSplitPane(herdr, { sourcePane: src, cwd, command, ratio: ratio(values), focus: !values["no-focus"], name, onTerminal: (t) => (terminal = t) });
	} catch (error) {
		if (reserved) dropPending(reserved.link);
		throw error;
	}
	if (reserved) {
		try {
			const who = name ? ` ${name}` : "";
			// The pick may already have ended (cancelled) and closed the link: never announce a closed link as watching.
			if (!bindObserver(reserved.link, pane, terminal)) watching = " The watch link was closed before it was bound (the pick ended first).";
			else watching = reserved.mode === "every-turn"
				? ` Watching (every-turn): each finished turn is announced; /split unwatch${who} stops it.`
				: ` Watching (on-demand): /split send${who} announces the new turns; /split unwatch${who} stops it.`;
		} catch (error) {
			dropPending(reserved.link);
			console.error(`herdr-split: could not open the watch link: ${(error as Error).message}`);
			watching = ` The watch link could not be opened: ${(error as Error).message}`;
		}
	}
	console.log(values.pick
		? `herdr-split: pick the branch point in pane ${pane}; ${agent.name} starts there after you choose.${watching}`
		: `herdr-split: ${agent.name} starts in pane ${pane}, branched after the last message.${watching}`);
	return 0;
}

/** Runs inside the new pane: the last turn, or with --pick a turn chosen with fzf, then become the target agent. */
async function pick(values: Values): Promise<number> {
	const { agent: resolved, role, name, model } = target(values);
	let prompt = normalizePrompt(values.prompt);
	if (values["prompt-file"]) {
		const text = readFileSync(values["prompt-file"], "utf8");
		unlinkSync(values["prompt-file"]);
		prompt = normalizePrompt(text);
	}
	// Before fzf: a split that would close after a turn it never has fails before the user picks one.
	const once = resolveOnce(values.once === true, role);
	checkOnce(once, prompt, role);
	const kind = sourceKind(values["source-kind"]);
	const agent = resolved ?? sourceAgentFor(values["source-agent"] || kind, kind, configFile());
	modelArgs(agent, model); // before fzf: a model the agent cannot take fails before the user picks a turn
	const src = required(values, "source-pane");
	const self = sourcePane(undefined);
	const session = readSession(kind, required(values, "session"));
	// The link `split`/`launch` opened for this pane (its observer), if opening it worked: the notice says "watching" only then,
	// and the link closes when this pick ends without a running agent (cancelled, or the agent failed to start).
	// With `--link` (what split passes) it is that link, which exists from before the pane did; an older caller without it is found by its observer pane.
	const ownLink = () => (values.watch === undefined ? undefined : values.link !== undefined ? (linkIsOpen(values.link) ? values.link : undefined) : listOpen(src).find((l) => l.observer === self)?.link);
	const closeOwnLink = () => {
		const link = ownLink();
		if (!link) return;
		try {
			closeLink(link);
		} catch (e) {
			console.error(`herdr-split: could not close the watch link ${link}: ${(e as Error).message}`);
		}
	};
	try {
		let turn = session.turns[session.turns.length - 1];
		if (values.pick) {
			const lines = [...session.turns].reverse().map((t) => `${t.index}\t${t.index}. ${t.prompt.replace(/\t/g, " ")}`);
			const fzf = spawnSync("fzf", ["--delimiter", "\t", "--with-nth", "2..", "--no-sort", "--header", "Branch after which turn? The branch keeps that turn and everything before it. Esc cancels."], {
				input: lines.join("\n"),
				stdio: ["pipe", "pipe", "inherit"],
				encoding: "utf8",
			});
			if (fzf.error) throw new UsageError(`fzf is required for picking: ${fzf.error.message}`);
			const index = Number(String(fzf.stdout).split("\t")[0]);
			turn = session.turns.find((t) => t.index === index);
			if (fzf.status !== 0 || !turn) {
				console.error("herdr-split: split cancelled");
				closeOwnLink();
				return 130;
			}
		}
		if (!turn) throw new UsageError("The conversation has no messages to branch from yet");
		const cwd = session.cwd || process.cwd();
		const plan = prepareTarget({ agent, session, cutId: turn.cutId, outDir: outDir(), model });
		const link = ownLink();
		spawnNotify(self, splitNotice({ sourcePane: src, sourceAgent: values["source-agent"] || kind, cwd, transcript: plan.transcript, name, role, prompt, watch: link !== undefined, once }), name, once ? { agent: agent.name, sourcePane: src, sourceSession: conversationId(kind, values.session!), link } : undefined);
		const run = spawnSync("sh", ["-c", plan.command], { stdio: "inherit", cwd });
		// The shell could not run the agent (126 not executable, 127 not found, or no shell): there is nothing to observe.
		if (run.error || run.status === 126 || run.status === 127) closeOwnLink();
		return run.status ?? 1;
	} catch (e) {
		closeOwnLink();
		throw e;
	}
}

/** Exit status: 1 when a `--once` run failed to deliver its note or to close the pane. */
async function notify(values: Values): Promise<number> {
	if (!values.once) for (const option of ["agent", "source-pane", "source-session", "link", "session"] as const) if (values[option] !== undefined) throw new UsageError(`notify takes --${option} only with --once`);
	const notice = readFileSync(required(values, "notice-file"), "utf8");
	const pane = required(values, "pane");
	// Before anything is sent: a --once notify that cannot run fails now, not after the notice.
	const once = values.once ? { agent: resolveAgent(required(values, "agent"), configFile()), sourcePane: required(values, "source-pane") } : undefined;
	const baseline = await waitAndNotify(herdr, { pane, notice, timeoutMs: Number(values.timeout), intervalMs: 500, name: checkName(values.name) });
	console.log(`notice submitted to ${pane}`);
	if (!once) return 0;
	const result = await runOnce(herdr, { pane, notice, sourcePane: once.sourcePane, sourceSession: values["source-session"], name: checkName(values.name), agentName: once.agent.name, format: once.agent.format, sessionFile: values.session, link: values.link, baseline, log: (line) => console.log(line) });
	return result === "failed" || result === "closed-failed" ? 1 : 0;
}

/** Announce detached, so a source hook never waits for herdr; its output goes to the link's announce.log (owner-only). */
function spawnAnnounce(link: string): void {
	const fd = openSync(join(stateRoot(), link, "announce.log"), "a", 0o600);
	spawn(process.execPath, [CLI, "watch", "send", "--link", link], { detached: true, stdio: ["ignore", fd, fd], env: process.env }).unref();
}

async function readStdin(): Promise<string> {
	let text = "";
	for await (const chunk of process.stdin) text += chunk;
	return text;
}

/** Internal `watch <action>`: the link store behind /split --watch and the source adapters. */
async function watch(values: Values, action: string | undefined): Promise<number> {
	const link = () => required(values, "link");
	switch (action) {
		case "open": {
			const opened = openLink({ link: values.link, observer: required(values, "observer"), source: required(values, "source-pane"), mode: values.mode, sourceSession: values["source-session"], observerTerminal: values["observer-terminal"] });
			console.log(JSON.stringify(opened));
			return 0;
		}
		case "forward": {
			let turn: { source?: unknown; prompt?: unknown; reply?: unknown };
			try {
				turn = JSON.parse(await readStdin());
				if (turn === null || typeof turn !== "object" || Array.isArray(turn)) throw new Error("expected a JSON object");
			} catch (e) {
				throw new UsageError(`watch forward reads {"source","prompt","reply"} as JSON on stdin: ${(e as Error).message}`);
			}
			const done = forward(link(), turn);
			if (done?.announce) spawnAnnounce(link());
			return 0;
		}
		case "send": {
			const r = announce(link());
			if (r.status === "sent") {
				const range = r.from === r.to ? `turn ${r.to}` : `turns ${r.from}-${r.to}`;
				console.log(`announced ${range} of link ${link()}${r.uncertain ? " (delivery uncertain)" : ""}`);
				if (r.uncertain) console.error(`herdr-split: herdr agent prompt timed out: ${range} of link ${link()} may not have reached the observer, and will not be announced again`);
			}
			else if (r.status === "nothing") console.log(`nothing to announce on link ${link()}`);
			else if (r.status === "in-progress") console.log(`an announce is already running on link ${link()}; it announces these turns when it finishes`);
			else if (r.status === "closed-link") console.error(`herdr-split: link ${link()} is closed`);
			else if (r.status === "observer-gone") console.error(`herdr-split: the observer pane of link ${link()} no longer exists; link closed`);
			else console.error(`herdr-split: ${r.message}; the link stays open`);
			return r.status === "sent" || r.status === "nothing" || r.status === "in-progress" ? 0 : 1;
		}
		case "drain":
			process.stdout.write(drain(link()));
			return 0;
		case "close":
			closeLink(link());
			return 0;
		case "list":
			console.log(JSON.stringify(listOpen(values["source-pane"], values["source-session"])));
			return 0;
		default:
			throw new UsageError(`watch needs one of open|forward|send|drain|close|list${action ? ` (unknown action "${action}")` : ""}`);
	}
}

/**
 * Internal `watch-hook claude prompt|stop`: Claude Code's UserPromptSubmit / Stop hooks (hook JSON on stdin).
 * `prompt` remembers the prompt and prints the pending observer notes (Claude adds stdout to the context); `stop`
 * forwards the finished turn to every open link of this pane. It runs on every prompt, so it does nothing (no
 * stdin read, no output) without HERDR_PANE_ID or an open link, and it never fails: problems go to one stderr line.
 */
async function watchHook(source: string | undefined, event: string | undefined): Promise<number> {
	if (source === "agy") return await agyHook(event);
	try {
		if (source !== "claude" || (event !== "prompt" && event !== "stop")) throw new Error(`expected "claude prompt" or "claude stop", got "${[source, event].filter(Boolean).join(" ")}"`);
		const pane = process.env.HERDR_PANE_ID;
		if (!pane) return 0;
		const links = listOpen(pane);
		if (!links.length) return 0;
		let input: { session_id?: unknown; prompt?: unknown; last_assistant_message?: unknown };
		try {
			input = JSON.parse(await readStdin());
			if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("expected a JSON object");
		} catch (e) {
			throw new Error(`cannot read the hook input: ${(e as Error).message}`);
		}
		const session = typeof input.session_id === "string" ? input.session_id : "";
		// Only the links this conversation opened (or old links without an identity): another conversation in the pane is not theirs.
		const mine = listOpen(pane, session);
		const problems: string[] = [];
		let out = "";
		for (const { link } of mine) {
			try {
				if (event === "prompt") {
					try {
						rememberPrompt(link, session, typeof input.prompt === "string" ? input.prompt : "");
					} catch (e) {
						problems.push((e as Error).message);
					}
					// A /split turn is not a conversation turn: its notes wait for the next prompt, and its stop forwards nothing.
					if (!isSplitInvocation(typeof input.prompt === "string" ? input.prompt : "")) out += drain(link);
				} else {
					let prompt = "";
					try {
						prompt = recallPrompt(link, session);
					} catch (e) {
						problems.push((e as Error).message);
					}
					// No remembered prompt: this turn's prompt hook ran before the link existed (the /split --watch turn that
					// opened it) or failed, so it is not a turn to forward.
					if (!prompt || isSplitInvocation(prompt)) continue;
					const done = forward(link, { source: "claude", prompt, reply: input.last_assistant_message });
					if (done?.announce) spawnAnnounce(link);
				}
			} catch (e) {
				problems.push(`link ${link}: ${(e as Error).message}`);
			}
		}
		if (out) process.stdout.write(out);
		if (problems.length) throw new Error([...new Set(problems)].join("; "));
	} catch (e) {
		console.error(`herdr-split: watch-hook: ${((e as Error).message || String(e)).replace(/\s+/g, " ")}`);
	}
	return 0;
}

/** The steps of the agy transcript the hook points at; a missing or unreadable one is an error naming the reason. */
function agyTranscript(input: { transcriptPath?: unknown }): PathEntry[] {
	if (typeof input.transcriptPath !== "string") throw new Error("the hook input has no transcriptPath");
	try {
		return readSession("agy", input.transcriptPath).path;
	} catch (e) {
		throw new Error(`cannot read the transcript: ${(e as Error).message}`);
	}
}

/** Text compared for lag detection: the same unwrap on both sides, whitespace trimmed and collapsed. */
function normalized(text: string): string {
	return agyUserText(text).replace(/\s+/g, " ").trim();
}

/** What the user typed according to the hook, or undefined when it must come from the transcript (absent, or the notes `pre` injected). */
function agyTyped(input: { lastUserInput?: unknown }): string | undefined {
	if (typeof input.lastUserInput !== "string") return undefined;
	const last = agyUserText(input.lastUserInput);
	return isNotesBlock(last) ? undefined : last;
}

const NOT_FORWARDED = "the turn was not forwarded";

/**
 * Internal `watch-hook agy pre|stop`: agy's PreInvocation / Stop hooks (hook JSON on stdin; stdout must be JSON).
 * `pre` injects the pending observer notes of every open link of this pane as a user-level step (`userMessage`, never a system step), only on the first model
 * call of a turn (invocationNum 0); `stop` forwards the finished turn (lastUserInput plus the last model text of the
 * transcript) to every open link. A /split turn does neither. It always prints `{}` or one JSON object and exits 0;
 * it does nothing (no stdin read) without HERDR_PANE_ID or an open link, and a problem is one stderr line.
 */
async function agyHook(event: string | undefined): Promise<number> {
	let out = "{}";
	try {
		if (event !== "pre" && event !== "stop") throw new Error(`expected "agy pre" or "agy stop", got "agy${event ? ` ${event}` : ""}"`);
		const pane = process.env.HERDR_PANE_ID;
		const links = pane ? listOpen(pane) : [];
		if (!links.length) return finish(out);
		let input: { invocationNum?: unknown; lastUserInput?: unknown; transcriptPath?: unknown; conversationId?: unknown };
		try {
			input = JSON.parse(await readStdin());
			if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("expected a JSON object");
		} catch (e) {
			throw new Error(`cannot read the hook input: ${(e as Error).message}`);
		}
		// Only the links this conversation opened (or old links without an identity): another conversation in the pane is not theirs.
		const mine = listOpen(pane!, typeof input.conversationId === "string" ? input.conversationId : "");
		if (!mine.length) return finish(out);
		if (event === "pre") {
			if (input.invocationNum !== 0 || isSplitInvocation(agyTyped(input) ?? (agyTranscript(input).findLast((e) => e.role === "user")?.text ?? ""))) return finish(out);
			const problems: string[] = [];
			let notes = "";
			for (const { link } of mine) {
				try {
					notes += drain(link);
				} catch (e) {
					problems.push(`link ${link}: ${(e as Error).message}`);
				}
			}
			if (notes) out = JSON.stringify({ injectSteps: [{ userMessage: notes }] });
			if (problems.length) throw new Error([...new Set(problems)].join("; "));
			return finish(out);
		}
		const problems: string[] = [];
		const typed = agyTyped(input);
		if (typed !== undefined && isSplitInvocation(typed)) return finish(out);
		// Never forward an empty reply from an unreadable transcript, nor pair a prompt with a lagging transcript's previous reply:
		// the transcript's last user step must be the hook's prompt (compared as normalised text), and, with the prompt taken from
		// the transcript, it must come after the last turn forwarded.
		const path = agyTranscript(input);
		const at = path.findLastIndex((e) => e.role === "user");
		if (at < 0) throw new Error("the transcript has no user step yet (it lags)");
		const prompt = path[at]!.text;
		if (typed !== undefined && normalized(typed) !== normalized(prompt)) throw new Error("the transcript does not end with this prompt yet (it lags)");
		if (isSplitInvocation(prompt)) return finish(out);
		const reply = path.slice(at + 1).findLast((e) => e.role === "assistant" && e.text.trim())?.text ?? "";
		// Only a real integer step id: Number("") or Number(null) would be 0 and block every later turn.
		const id = path[at]!.id;
		const step = /^\d+$/.test(id) ? Number(id) : Number.NaN;
		const lagging: string[] = [];
		for (const { link } of mine) {
			try {
				const done = forward(link, { source: "agy", prompt, reply }, Number.isInteger(step) ? { agyStep: step } : {});
				if (done?.lagging) lagging.push(link);
				else if (done?.announce) spawnAnnounce(link);
			} catch (e) {
				problems.push(`link ${link}: ${(e as Error).message}`);
			}
		}
		// Per link: another link may have forwarded this turn, so the lag is only true for the links named here.
		for (const link of lagging.reverse()) problems.unshift(`link ${link}: the transcript has no new user step since the last forwarded turn (it lags)`);
		if (problems.length) throw new Error([...new Set(problems)].join("; "));
	} catch (e) {
		let message = ((e as Error).message || String(e)).replace(/\s+/g, " ");
		// Every stop failure says the turn is lost, so a reader of the log never wonders.
		if (event === "stop" && !message.endsWith(NOT_FORWARDED)) message += `; ${NOT_FORWARDED}`;
		console.error(`herdr-split: watch-hook: ${message}`);
	}
	return finish(out);
}

function finish(out: string): number {
	process.stdout.write(out);
	return 0;
}

/** `--prompt -x` is ambiguous to parseArgs; pass a single-dash value as `--prompt=-x`. Anything starting with `--` stays an option. */
function joinPromptValue(argv: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const next = argv[i + 1];
		if (argv[i] === "--prompt" && next !== undefined && /^-(?!-)/.test(next)) out.push(`--prompt=${argv[++i]}`);
		else out.push(argv[i]!);
	}
	return out;
}

export async function main(argv: string[]): Promise<number> {
	try {
		const parsed = parseArgs({ args: joinPromptValue(argv), options: OPTIONS, allowPositionals: true, strict: true, tokens: true });
		const { positionals } = parsed;
		const values = single(parsed.values);
		if (parsed.tokens.filter((t) => t.kind === "option" && t.name === "once").length > 1) throw new UsageError("--once can be given only once");
		const [command] = positionals;
		if ((values.json || values.slash) && command !== "help" && !values.help) throw new UsageError("--json and --slash only work with help");
		if (values["args-from-transcript"] && command !== "split") throw new UsageError("--args-from-transcript only works with split");
		if (values["prompt-file"] !== undefined && command !== "pick") throw new UsageError("--prompt-file only works with pick");
		if (values.json && values.slash) throw new UsageError("--json and --slash cannot be combined");
		// Every command takes only the options it uses (--help works after any command and wins).
		const accepted = acceptedOptions(command);
		if (accepted && !values.help) {
			const foreign = parsed.tokens.find((t) => t.kind === "option" && !accepted.has(t.name));
			if (foreign?.kind === "option") throw new UsageError(`${command} does not take --${foreign.name}`);
		}
		if (command === "help" || values.help) {
			const agents = listAgents(configFile());
			const roles = rolesWithWarnings(agents);
			if (values.json) console.log(JSON.stringify(helpJson(agents, roles), null, 2));
			else if (values.slash) console.log(`herdr-split: usage: ${slashUsage(agents, roles)}`);
			else process.stdout.write(helpText(agents, roles));
		} else if (command === "launch") await launch(values);
		else if (command === "split") return await split(values);
		else if (command === "pick") return await pick(values);
		else if (command === "notify") return await notify(values);
		else if (command === "note") {
			addNote(required(values, "link"), required(values, "from"), required(values, "text"));
		} else if (command === "watch") return await watch(values, positionals[1]);
		else if (command === "watch-hook") return await watchHook(positionals[1], positionals[2]);
		else if (command === "roles") {
			const rolesFile = configFile("roles.json");
			const { roles, skipped } = loadRoles(rolesFile, listAgents(configFile()));
			for (const s of skipped) console.error(`herdr-split: ignoring ${s.source}: ${s.reason}`);
			// A role file's body is Markdown over several lines; roles.json and built-in prompts stay as they are.
			const shown = (r: Role) => (r.source === "built-in" || r.source === rolesFile ? r.prompt : r.prompt.replace(/\s+/g, " ").trim());
			for (const r of roles) console.log(`${r.name}\t${r.agent ?? "-"}\t${shown(r)}\t${r.source}${r.watch ? `\twatch=${r.watch}` : ""}${r.model ? `\tmodel=${r.model}` : ""}${r.once ? "\tonce=true" : ""}`);
			for (const s of skipped) console.log(`${s.name}\t-\tignored: ${s.reason}\t${s.source}`);
		} else if (command === "agents") {
			for (const a of listAgents(configFile())) console.log(`${a.name}\t${a.exec}`);
		} else throw new UsageError(`${usageLine()}${command ? ` (unknown command "${command}")` : ""}`);
		return 0;
	} catch (error) {
		console.error(`herdr-split: ${(error as Error).message}`);
		return error instanceof UsageError || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS") ? 2 : 1;
	}
}

if (process.argv[1] === CLI) process.exitCode = await main(process.argv.slice(2));
