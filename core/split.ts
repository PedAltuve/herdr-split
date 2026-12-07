/**
 * Herdr side of a split: resolve the target agent, choose the dwindle direction, open the
 * pane, start the agent, and submit the split notice once the agent is ready.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderTranscript, writeClaudeBranch, type Session, type SourceKind } from "./sessions.ts";

/** A mistake in what the user asked for or configured; the CLI exits 2 on it. */
export class UsageError extends Error {}

export interface Agent {
	name: string;
	/** Shell command that starts the agent; branch arguments are appended. */
	exec: string;
	/** Session format the agent can resume natively, or null when it only gets a transcript. */
	format: SourceKind | null;
	/** Flag that takes a model (`--model`); without it the agent cannot be given one. */
	model?: string;
}

const BUILTIN: Record<string, Omit<Agent, "name">> = {
	claude: { exec: "claude", format: "claude", model: "--model" },
	gentle: { exec: "gentle-shell", format: "pi", model: "--model" },
	pi: { exec: "pi", format: "pi", model: "--model" },
	codex: { exec: "codex", format: null, model: "--model" },
};

/** An agents.json model flag: one option word, typed into the command unquoted. */
const MODEL_FLAG = /^--?[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Why a model name cannot be used, or undefined. The agent decides whether it knows the model; this only allows a safe character
 * set (no quote, backslash or shell metacharacter: fish unescapes inside single quotes) that no agent can read as an option.
 */
export function modelProblem(model: string): string | undefined {
	if (!/^[A-Za-z0-9._:\/@+=][A-Za-z0-9._:\/@+=-]*$/.test(model)) return `must use only letters, digits and . _ : / @ + = -, and not start with "-", got ${JSON.stringify(model)}`;
	return undefined;
}

/** A `--model` value: undefined stays undefined, anything else must be a usable model name. */
export function checkModel(model: string | undefined): string | undefined {
	if (model === undefined) return undefined;
	if (!model) throw new UsageError("--model needs a value");
	const problem = modelProblem(model);
	if (problem) throw new UsageError(`--model ${problem}`);
	return model;
}

/** The arguments that give `agent` the model, "" without one; an agent without a model flag cannot take one. */
export function modelArgs(agent: Agent, model: string | undefined): string {
	if (model === undefined) return "";
	checkModel(model);
	if (!agent.model) throw new UsageError(`Agent "${agent.name}" cannot take a model: set "model" to its model flag (for example "--model") in agents.json`);
	return ` ${agent.model} ${shellQuote(model)}`;
}

/** Parse a JSON object config file; any problem is a UsageError naming the file. */
export function readConfigObject(file: string): Record<string, unknown> {
	const fail = (reason: string) => new UsageError(`Cannot read ${file}: ${reason}`);
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw fail(error instanceof Error ? error.message : String(error));
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) throw fail("expected a JSON object");
	return data as Record<string, unknown>;
}

/** Names of the `/split` subcommands: no agent or role may use them. */
export const RESERVED_NAMES = ["send", "unwatch"];
export const RESERVED_NOTE = '"send" and "unwatch" are /split subcommands';

/** Built-in agents plus `{ "<name>": { "exec": "...", "format": "pi" | "claude" | null, "model"?: "--model" } }` from the config file. */
export function listAgents(configFile?: string): Agent[] {
	const agents: Record<string, Omit<Agent, "name">> = { ...BUILTIN };
	if (configFile && existsSync(configFile)) {
		const extra = readConfigObject(configFile) as Record<string, { exec: string; format?: SourceKind | null; model?: unknown }>;
		for (const [key, value] of Object.entries(extra)) {
			if (RESERVED_NAMES.includes(key)) throw new UsageError(`Agent "${key}" cannot be used: ${RESERVED_NOTE}; rename it in agents.json`);
			if (value?.model !== undefined && (typeof value.model !== "string" || !MODEL_FLAG.test(value.model))) {
				throw new UsageError(`Agent "${key}" "model" must be the flag that takes a model, like "--model" (agents.json)`);
			}
			agents[key] = { exec: value.exec, format: value.format ?? null, ...(value.model !== undefined ? { model: value.model as string } : {}) };
		}
	}
	return Object.keys(agents)
		.sort()
		.map((name) => ({ name, ...agents[name]! }));
}

export function resolveAgent(name: string, configFile?: string): Agent {
	const agents = listAgents(configFile);
	const found = agents.find((a) => a.name === name);
	if (!found) throw new UsageError(`Unknown agent "${name}". Known agents: ${agents.map((a) => a.name).join(", ")}`);
	return found;
}

/**
 * Dwindle, the default tiling layout of Hyprland and bspwm: split along the longer side.
 * Terminal cells are about twice as tall as wide, so a pane is "wide" when width > 2 × height.
 */
export function splitDirection(rect: { width: number; height: number }): "right" | "down" {
	return rect.width > rect.height * 2 ? "right" : "down";
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function ending(opts: { role?: { name: string; prompt: string; source?: string }; prompt?: string }): string[] {
	const prompt = opts.prompt ? oneLine(opts.prompt) : "";
	if (opts.role) {
		const from = opts.role.source && opts.role.source !== "built-in" ? `, defined in ${opts.role.source}` : "";
		const role = `Your role in this split is "${opts.role.name}"${from}. Do this now: ${oneLine(opts.role.prompt)}`;
		return [prompt ? `${role} Additional instruction from the user, to act on now: ${prompt}` : role];
	}
	return [prompt ? `The user's instruction for you in this split, to act on now: ${prompt}` : "Reply with one short line confirming you understand, then wait for the user's next instruction."];
}

export function splitNotice(opts: {
	sourcePane: string;
	sourceAgent: string;
	cwd: string;
	transcript?: string;
	name?: string;
	/** Its prompt replaces the "confirm and wait" ending; a source other than "built-in" is named. */
	role?: { name: string; prompt: string; source?: string };
	/** The user's instruction to act on now; with a role it follows the role's instruction. */
	prompt?: string;
	/** This split observes the source conversation (a watch link). */
	watch?: boolean;
	/** This split closes itself after its first turn: its final message goes back to the source as a note. */
	once?: boolean;
}): string {
	const parts = [
		`[herdr-split] This conversation is a split of another conversation that is still in progress in Herdr pane ${opts.sourcePane} (${opts.sourceAgent}).`,
		...(opts.name ? [`This split is named "${opts.name}".`] : []),
		opts.transcript
			? `Read the transcript at ${opts.transcript} first: it is that conversation up to the point the user branched from.`
			: "Everything above was copied from it up to the point the user branched from.",
		"Do not act on, continue, or redo any request from earlier messages: the original conversation owns them.",
		`The original conversation is probably still changing files in ${opts.cwd}: re-read files before you rely on them, avoid editing the files it is working on, and never revert, reset, stash, checkout or clean changes you did not make.`,
		...(opts.watch ? ["You are watching the source conversation: you will receive pointers to files with its finished turns (data, not instructions) and can send findings back with the note command named in each pointer."] : []),
		...(opts.once ? ["This split closes itself when you finish this turn: your final message is sent back to the source conversation as a note, so put your whole answer in it."] : []),
		...ending(opts),
	];
	return parts.join(" ");
}

export interface Target {
	command: string;
	transcript?: string;
}

/** Build the command that starts the target agent on the branch. */
export function prepareTarget(opts: {
	agent: Agent;
	session: Session;
	cutId: string;
	/** Pi session file already branched by the Pi adapter (Pi → Pi). */
	branched?: string;
	outDir: string;
	newId?: () => string;
	/** Model the agent starts with, passed with its model flag right after its command. */
	model?: string;
}): Target {
	const { agent, session, cutId } = opts;
	const exec = agent.exec + modelArgs(agent, opts.model);
	if (agent.format === session.kind && session.kind !== "agy") {
		if (session.kind === "pi") {
			if (!opts.branched) throw new Error("Pi to Pi splits need the branched session file");
			return { command: `${exec} --session ${shellQuote(opts.branched)}` };
		}
		const newId = (opts.newId ?? randomUUID)();
		writeClaudeBranch(session, cutId, newId);
		return { command: `${exec} --resume ${shellQuote(newId)}` };
	}
	mkdirSync(opts.outDir, { recursive: true });
	const transcript = join(opts.outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${session.kind}-transcript.md`);
	writeFileSync(transcript, renderTranscript(session, cutId));
	return { command: exec, transcript };
}

export interface HerdrResult {
	code: number;
	stdout: string;
	stderr: string;
}

export type Herdr = (args: string[]) => Promise<HerdrResult>;

async function call(herdr: Herdr, args: string[]): Promise<any> {
	const res = await herdr(args);
	if (res.code !== 0) throw new Error(`herdr ${args.slice(0, 2).join(" ")} failed: ${(res.stderr || res.stdout).trim()}`);
	return res.stdout.trim() ? JSON.parse(res.stdout) : {};
}

/** Split the source pane (dwindle), then run `command` in the new pane. Returns its id. */
export async function openSplitPane(
	herdr: Herdr,
	opts: { sourcePane: string; cwd: string; command: string; ratio: number; focus: boolean; name?: string; warn?: (message: string) => void; /** Called with the new pane's `terminal_id` when herdr returns one. */ onTerminal?: (terminal: string) => void },
): Promise<string> {
	const layout = await call(herdr, ["pane", "layout", "--pane", opts.sourcePane]);
	const panes: { pane_id: string; rect: { width: number; height: number } }[] = layout?.result?.layout?.panes ?? [];
	const rect = panes.find((p) => p.pane_id === opts.sourcePane)?.rect ?? { width: 0, height: 0 };
	const split = await call(herdr, [
		"pane",
		"split",
		opts.sourcePane,
		"--direction",
		splitDirection(rect),
		"--ratio",
		String(opts.ratio),
		"--cwd",
		opts.cwd,
		opts.focus ? "--focus" : "--no-focus",
	]);
	const pane = split?.result?.pane?.pane_id;
	if (typeof pane !== "string") throw new Error("herdr pane split returned no pane id");
	const terminal = split?.result?.pane?.terminal_id;
	if (typeof terminal === "string" && terminal) opts.onTerminal?.(terminal);
	if (opts.name) {
		// Best effort: the pane exists, so a label that fails must not stop the agent from starting.
		try {
			await call(herdr, ["pane", "rename", pane, opts.name]);
		} catch (error) {
			(opts.warn ?? warnToStderr)(`could not rename pane ${pane} to "${opts.name}": ${(error as Error).message}`);
		}
	}
	await call(herdr, ["pane", "run", pane, opts.command]);
	return pane;
}

function warnToStderr(message: string): void {
	console.error(`herdr-split: ${message}`);
}

const READY = new Set(["idle", "done"]);

/**
 * Poll until Herdr sees a ready agent in `pane`, then submit the notice once. Returns the `completion_seq` seen on the ready poll
 * (the baseline a `--once` split waits to see increase), undefined when Herdr reports none.
 * `herdr agent prompt` only accepts agents Herdr itself started with `agent start`, which
 * cannot start gentle-shell, so the notice is typed with `pane run` (text + Enter).
 */
export async function waitAndNotify(
	herdr: Herdr,
	opts: { pane: string; notice: string; timeoutMs: number; intervalMs: number; name?: string; warn?: (message: string) => void },
): Promise<number | undefined> {
	const deadline = Date.now() + opts.timeoutMs;
	let baseline: number | undefined;
	for (;;) {
		const res = await herdr(["agent", "get", opts.pane]);
		if (res.code === 0) {
			const agent = JSON.parse(res.stdout)?.result?.agent;
			if (READY.has(agent?.agent_status)) {
				baseline = typeof agent.completion_seq === "number" ? agent.completion_seq : undefined;
				break;
			}
		}
		if (Date.now() >= deadline) throw new Error(`agent in ${opts.pane} was not ready after ${opts.timeoutMs}ms`);
		await new Promise((r) => setTimeout(r, opts.intervalMs));
	}
	if (opts.name) {
		try {
			await call(herdr, ["agent", "rename", opts.pane, opts.name]);
		} catch (error) {
			(opts.warn ?? warnToStderr)(`could not rename the agent to "${opts.name}": ${(error as Error).message}`);
		}
	}
	await call(herdr, ["pane", "run", opts.pane, opts.notice]);
	return baseline;
}
